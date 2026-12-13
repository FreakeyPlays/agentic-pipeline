import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { createInterface } from 'node:readline'
import { createTrace, RepairError } from './agent-trace.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { source, decide } from './repair-policy.cjs'
import { sanitize } from './format-ci-logs.cjs'

const env = process.env
// Keep the model key out of Git and project subprocesses. Only Pi receives it.
const apiKey = env.LLM_API_KEY
delete env.LLM_API_KEY
const checkout = realpathSync('source')
const maxCalls = 6 // Shared across all Pi sessions for one PR revision.
const agents = fileURLToPath(new URL('../agents/', import.meta.url))
const guard = fileURLToPath(new URL('./pi-tool-guard.mjs', import.meta.url))
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'))

const healing = readJSON(join(agents, 'healing.json'))
const logging = healing.logging ?? {}
const clean = (value) =>
  sanitize(apiKey ? String(value).replaceAll(apiKey, '***') : String(value))
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 350)
class ConfigurationError extends Error {}

function configure(directory, metrics) {
  const defaultProvider = 'saia'
  const { model: defaultModel, thinking: defaultThinkingLevel = 'off' } = healing
  const provider = readJSON(join(agents, 'models.json')).providers[defaultProvider]
  const model = provider?.models.find((m) => m.id === defaultModel)
  if (!model) throw new ConfigurationError('Unknown model in models.json')
  if (
    !['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(defaultThinkingLevel) ||
    (!model.reasoning && defaultThinkingLevel !== 'off')
  )
    throw new ConfigurationError('Unsupported thinking setting for selected model')
  const url = new URL(provider.baseUrl)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new ConfigurationError('Invalid model endpoint')
  metrics.model = defaultModel
  metrics.thinking =
    model.compat?.supportsReasoningEffort === false ? 'model-managed' : defaultThinkingLevel
  // Keep the CI runtime policy fixed. The trusted guard enables tools on session start.
  const piSettings = {
    defaultProvider,
    defaultModel,
    defaultThinkingLevel,
    defaultTools: [],
    retry: { enabled: false, provider: { timeoutMs: 60000, maxRetries: 0 } },
    compaction: { enabled: false },
  }
  writeFileSync(join(directory, 'settings.json'), JSON.stringify(piSettings))
  copyFileSync(join(agents, 'models.json'), join(directory, 'models.json'))
}

// One Pi process can make multiple model calls and execute native tools.
async function runPi(directory, input, metrics, timeout, trace) {
  if (!apiKey) throw new RepairError('AUTH_ERROR', 'Missing LLM_API_KEY')
  // Project-local Pi settings must never override the trusted agent configuration.
  if (lstatSync(join(checkout, '.pi'), { throwIfNoEntry: false }))
    throw new RepairError('POLICY_REJECTED', 'Project Pi settings forbidden')
  const turns = maxCalls - metrics.calls
  const child = spawn(
    'pi',
    [
      '--print',
      '--mode',
      'json',
      '--agent-dir',
      directory,
      '--system-prompt',
      readFileSync(join(agents, 'healer.md'), 'utf8'),
      '--offline',
      '--no-session',
      '--no-extensions',
      '--extension',
      guard,
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-context-files',
      '--no-approve',
    ],
    {
      cwd: checkout,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        HOME: directory,
        PATH: env.PATH,
        LLM_API_KEY: apiKey,
        CI_EDITABLE: JSON.stringify(input.editable),
        CI_TURNS: String(turns),
      },
    }
  )
  const session = trace.session()
  const exit = new Promise((resolve) => {
    child.once('error', () => resolve(-1))
    child.once('close', resolve)
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
  child.stdin.on('error', () => {}) // A failed launch can close stdin before the write.
  child.stdin.end(JSON.stringify({ ...input, turns }))
  let bytes = 0
  child.stdout.on('data', (chunk) => {
    bytes += chunk.length
    if (bytes > 16 * 1024 * 1024) child.kill('SIGKILL')
  })
  try {
    for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (line.trim()) session.accept(JSON.parse(line))
    }
    const status = await exit
    if (bytes > 16 * 1024 * 1024)
      throw new RepairError('INVALID_RESPONSE', 'Pi output limit exceeded')
    if (child.killed) throw new RepairError('TIMEOUT', 'Pi session timed out')
    if (status === -1) throw new RepairError('AGENT_ERROR', 'Pi failed to start')
    if (metrics.calls > maxCalls)
      throw new RepairError('BUDGET_EXHAUSTED', 'Model call limit exceeded')
    const result = session.result()
    if (status !== 0) throw new RepairError('AGENT_ERROR', 'Pi exited unsuccessfully')
    return result
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exit
  }
}

function pnpm(...args) {
  const result = spawnSync('pnpm', args, {
    cwd: checkout,
    env: { PATH: env.PATH, HOME: env.HOME, CI: 'true' },
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error?.code === 'ETIMEDOUT')
    throw new RepairError('TIMEOUT', 'Project command timed out')
  if (result.error || result.signal) throw Error('Project command interrupted')
  if (result.status === 0) return null
  return { check: args[0], log: sanitize(result.stdout + '\n' + result.stderr).slice(-4000) }
}

async function heal(report, repo) {
  const start = Date.now()
  const metrics = {
    maxAttempts: Object.hasOwn(healing, 'maxAttempts') ? healing.maxAttempts : 1,
    autoFix: healing.autoFix ?? true,
    tokens: logging.tokenUsage === false ? undefined : 0,
    tools: logging.toolCalls === false ? undefined : 0,
    agentMs: 0,
    verificationMs: 0,
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT || 1),
    calls: 0,
    attempts: 0,
    lines: 0,
    head: report.head,
    runId: report.runId,
  }
  const trace = createTrace(logging, metrics)
  trace.log('healing.start', {}, true)
  const finish = (state, summary, changes = [], code = 'CONFIG_ERROR', httpStatus) => {
    const status = state === 'verified' ? 'SUCCESS' : state === 'skip' ? 'SKIPPED' : code
    const durationMs = Date.now() - start
    trace.log('healing.end', { status, httpStatus, durationMs }, true)
    const result = { ...metrics, state, status, httpStatus, summary: clean(summary), durationMs }
    writeFileSync('agent-trace.json', JSON.stringify({ ...result, events: trace.events }, null, 2))
    return { ...result, changes }
  }
  if (healing.enabled !== true || decide(report) !== 'heal') return finish('skip', 'Ineligible run')
  if (
    !['summary', 'detailed'].includes(logging.level ?? 'detailed') ||
    ['toolCalls', 'tokenUsage', 'verification', 'apiErrors'].some(
      (k) => k in Object(logging) && typeof logging[k] !== 'boolean'
    )
  )
    return finish('needs-human', 'Invalid logging configuration')
  if (!['propose', 'apply'].includes(healing.mode))
    return finish('needs-human', 'Expected propose or apply for mode in healing.json')
  if (
    !Number.isInteger(metrics.maxAttempts) ||
    metrics.maxAttempts < 1 ||
    metrics.maxAttempts > maxCalls
  )
    return finish('needs-human', `maxAttempts must be an integer from 1 to ${maxCalls}`)
  if (typeof metrics.autoFix !== 'boolean') return finish('needs-human', 'Expected boolean autoFix')
  if (!repo.files.length || repo.files.length > 5)
    return finish(
      'needs-human',
      'Expected 1–5 changed application source files',
      [],
      'POLICY_REJECTED'
    )
  const directory = mkdtempSync(join(tmpdir(), 'ci-heal-'))
  let stage = 'INSTALL_FAILED'
  const failures = report.checks.filter((c) => c.status === 'failure')
  let failure
  function verify(summary) {
    stage = 'POLICY_REJECTED'
    const { changes, lines } = repo.validate()
    metrics.lines = lines
    if (!changes.length) return
    trace.log('patch.validated', { lines, files: changes.map((c) => c.path) })
    for (const check of ['format:check', 'lint', 'typecheck', 'build', 'test']) {
      stage = 'VERIFICATION_FAILED'
      const begin = Date.now()
      failure = undefined
      try {
        failure = pnpm(check)
      } finally {
        const durationMs = Date.now() - begin
        metrics.verificationMs += durationMs
        if (logging.verification !== false)
          trace.log('check.end', {
            check,
            durationMs,
            status: failure === null ? 'SUCCESS' : 'VERIFICATION_FAILED',
          })
      }
      if (failure) break
    }
    stage = 'POLICY_REJECTED'
    if (!isDeepStrictEqual(repo.validate().changes, changes))
      throw new RepairError(stage, 'Working tree changed during verification')
    if (!failure) return finish('verified', summary, changes)
  }

  try {
    if (pnpm('install', '--frozen-lockfile'))
      return finish('needs-human', 'Dependency installation failed', [], stage)
    trace.log('install.end', { durationMs: Date.now() - start })
    stage = 'POLICY_REJECTED'
    repo.checkFiles()
    if (repo.validate().changes.length)
      return finish('needs-human', 'Installation changed tracked files', [], stage)
    const failed = failures.map((c) => c.id)
    if (metrics.autoFix && (failed.includes('format') || failed.includes('lint'))) {
      stage = 'AUTO_FIX_ERROR'
      trace.log('autofix.start')
      if (failed.includes('lint')) pnpm('exec', 'eslint', '--fix', ...repo.files)
      pnpm('exec', 'prettier', '--write', ...repo.files)
      const verified = verify('Automatic lint and formatting fixes')
      if (verified) return verified
    }
    stage = 'CONFIG_ERROR'
    configure(directory, metrics)
    while (metrics.attempts < metrics.maxAttempts && metrics.calls < maxCalls) {
      const timeout = 300000 - (Date.now() - start)
      if (timeout <= 0) throw new RepairError('TIMEOUT', 'Healing time budget exhausted')
      stage = 'INVALID_RESPONSE'
      delete metrics.diagnosis
      metrics.attempts++
      trace.log('agent.start', { model: metrics.model }, true)
      const begin = Date.now()
      let result
      try {
        result = await runPi(
          directory,
          { failures, diff: repo.diff(), editable: repo.files, failure },
          metrics,
          timeout,
          trace
        )
      } finally {
        const durationMs = Date.now() - begin
        metrics.agentMs += durationMs
        trace.log('agent.end', { durationMs }, true)
      }
      if (result.escalate) return finish('needs-human', result.escalate, [], 'ESCALATED')
      if (typeof result.summary !== 'string' || !result.summary.trim())
        throw Error('Missing summary')
      metrics.diagnosis = {}
      for (const field of ['diagnosis', 'rootCause', 'solution', 'justification']) {
        if (typeof result[field] === 'string') metrics.diagnosis[field] = clean(result[field])
      }
      const verified = verify(result.summary)
      if (verified) return verified
    }
    if (failure)
      return finish(
        'needs-human',
        'Verification failed at ' + failure.check,
        [],
        'VERIFICATION_FAILED'
      )
    return finish('needs-human', 'Repair budget exhausted', [], 'BUDGET_EXHAUSTED')
  } catch (error) {
    if (error instanceof RepairError)
      return finish('needs-human', error.message, [], error.code, error.httpStatus)
    if (error instanceof ConfigurationError) return finish('needs-human', error.message)
    const reason = {
      INVALID_RESPONSE: 'Pi did not return a valid repair response',
      POLICY_REJECTED: 'Source or patch failed validation',
      INSTALL_FAILED: 'Dependency installation interrupted',
      AUTO_FIX_ERROR: 'Automatic repair interrupted',
      VERIFICATION_FAILED: 'Project check interrupted',
      CONFIG_ERROR: 'Could not configure Pi',
    }
    return finish('needs-human', reason[stage], [], stage)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const report = readJSON('input/ci-report.json')
const { HEAD_SHA, BASE_SHA } = env
if (report.head !== HEAD_SHA || report.base !== BASE_SHA) throw Error('Stale CI report')
const result = await heal(report, source(checkout, BASE_SHA, HEAD_SHA))
writeFileSync('healing.json', JSON.stringify(result))
if (env.GITHUB_OUTPUT && healing.mode === 'apply' && result.state === 'verified')
  appendFileSync(env.GITHUB_OUTPUT, 'should_commit=true\n')
