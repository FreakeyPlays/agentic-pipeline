import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { env } from 'node:process'
import { fileURLToPath } from 'node:url'

const levels = ['CRITICAL', 'HIGH', 'ERROR', 'MEDIUM', 'WARNING', 'LOW', 'INFO']

function runScan({ version, rulesets, exclude }) {
  const validList = (list) =>
    Array.isArray(list) && list.every((item) => typeof item === 'string' && item.trim())

  if (
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !validList(rulesets) ||
    !rulesets.length ||
    !validList(exclude)
  ) {
    throw new Error('Invalid SAST configuration')
  }

  const args = [
    'run',
    '--spec',
    `semgrep==${version}`,
    'semgrep',
    'scan',
    '--json',
    '--time',
    '--metrics=off',
    '--disable-version-check',
    ...rulesets.map((rule) => `--config=${rule}`),
    ...exclude.map((path) => `--exclude=${path}`),
    '.',
  ]

  const scan = spawnSync('pipx', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })

  if (scan.error) throw new Error(`Could not run Semgrep: ${scan.error.code}`)
  if (scan.status !== 0) throw new Error(`Semgrep failed: ${scan.signal ?? scan.status}`)

  try {
    return JSON.parse(scan.stdout)
  } catch {
    throw new Error('Invalid Semgrep output')
  }
}

function summarizeIssues(errors) {
  const categories = {
    'Partial parsing': ['PartialParsing'],
    Parsing: ['Syntax error', 'Other syntax error', 'Lexical error', 'AST builder error'],
    Timeout: ['Timeout', 'Fixpoint timeout', 'Timeout during interfile analysis'],
    Memory: ['Out of memory', 'OOM during interfile analysis', 'Stack overflow'],
    Rules: [
      'Rule parse error',
      'Pattern parse error',
      'PatternParseError',
      'InvalidRuleSchemaError',
      'Incompatible rule',
      'IncompatibleRule',
      'Invalid YAML',
    ],
    Language: ['UnknownLanguageError', 'Missing plugin'],
    Dependencies: ['DependencyResolutionError'],
    Matching: ['Internal matching error', 'Too many matches'],
    Warning: ['SemgrepWarning'],
    Engine: ['SemgrepError', 'Fatal error'],
  }
  const counts = {}
  const labels = Object.keys(categories)

  for (const error of errors) {
    // Semgrep can include source locations after the type tag. Only emit fixed labels.
    const type = Array.isArray(error?.type) ? error.type[0] : error?.type
    const label = labels.find((key) => categories[key].includes(type)) ?? 'Other'
    counts[label] = (counts[label] ?? 0) + 1
  }

  return { counts, breakdown: formatCounts([...labels, 'Other'], counts) }
}

function formatCounts(labels, counts) {
  return labels
    .filter((label) => counts[label])
    .map((label) => `${label} ${counts[label]}`)
    .join(', ')
}

function summarizeResults(report) {
  const { results, errors, paths, skipped_rules: skipped = [] } = report ?? {}
  const files = paths?.scanned

  if (![results, errors, files, skipped].every(Array.isArray) || !files.length) {
    throw new Error('Invalid Semgrep report or no files scanned')
  }

  const counts = {}

  for (const finding of results) {
    const severity = finding?.extra?.severity
    const level = levels.includes(severity) ? severity : 'OTHER'
    counts[level] = (counts[level] ?? 0) + 1
  }

  const breakdown = formatCounts([...levels, 'OTHER'], counts)
  const issues = summarizeIssues(errors)
  const seconds = report.time?.profiling_times?.total_time
  const metrics = {
    status: errors.length || skipped.length ? 'partial' : 'full',
    files: files.length,
    findings: results.length,
    severities: counts,
    scanIssues: errors.length,
    issueTypes: issues.counts,
    skippedRules: skipped.length,
    scanSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
  }

  const summary = [
    metrics.status === 'partial' ? 'Partial scan' : 'Full scan',
    `Files ${files.length}`,
    `Findings ${results.length}` + (breakdown ? ` (${breakdown})` : ''),
    errors.length && `Scan issues ${errors.length} (${issues.breakdown})`,
    skipped.length && `Skipped rules ${skipped.length}`,
    metrics.scanSeconds !== null && `Scan ${metrics.scanSeconds.toFixed(2)} s`,
  ]
    .filter(Boolean)
    .join(' · ')

  return { summary, metrics }
}

function setOutput(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`)
}

function writeLocalReport({ summary, metrics }, { version, rulesets, reporting }) {
  const { localFormat, localJson } = reporting
  const report = { generatedAt: new Date().toISOString(), version, rulesets, ...metrics }
  let output = 'Disabled'

  if (localJson) {
    const directory = new URL('../../coverage/', import.meta.url)
    const file = new URL('sast-report.json', directory)
    try {
      mkdirSync(directory, { recursive: true })
      writeFileSync(file, JSON.stringify(report, null, 2) + '\n')
      output = fileURLToPath(file)
    } catch (error) {
      output = `Not written (${error.code})`
    }
  }

  if (localFormat === 'compact') {
    console.log(summary)
    if (localJson) console.log(`JSON report: ${output}`)
    return
  }

  const row = (label, value) => label.padEnd(20) + value
  const section = (title) => title + '\n' + '─'.repeat(36)
  const seconds = metrics.scanSeconds

  console.log(
    [
      section('Semgrep SAST Report'),
      row('Status', metrics.status === 'partial' ? 'Partial scan' : 'Full scan'),
      row('Version', version),
      row('Rulesets', rulesets.join(', ')),
      row('Files scanned', metrics.files),
      row('Scan duration', seconds === null ? '—' : seconds.toFixed(2) + ' s'),
      '',
      section('Findings'),
      ...[...levels, 'OTHER']
        .filter((level) => metrics.severities[level])
        .map((level) => row(level, metrics.severities[level])),
      row('Total', metrics.findings),
      '',
      section('Scan Issues'),
      ...Object.entries(metrics.issueTypes).map(([label, count]) => row(label, count)),
      row('Total', metrics.scanIssues),
      row('Skipped rules', metrics.skippedRules),
      '',
      row('JSON report', output),
    ].join('\n')
  )
}

function writeSummary({ summary, metrics }, artifacts) {
  console.log(summary)
  setOutput('summary', summary)

  if (!metrics || !artifacts.enabled || !env.RUNNER_TEMP) return

  try {
    const path = join(env.RUNNER_TEMP, 'sast-report.json')
    writeFileSync(path, JSON.stringify(metrics, null, 2) + '\n')
  } catch {
    console.warn('SAST artifact unavailable')
    return
  }
  setOutput('retentionDays', artifacts.retentionDays)
  setOutput('artifactReady', true)
}

try {
  const config = JSON.parse(readFileSync(new URL('../sast/config.json', import.meta.url), 'utf8'))
  const { enabled, reporting, artifacts, healing } = config ?? {}
  if (
    typeof enabled !== 'boolean' ||
    typeof reporting?.prComment !== 'boolean' ||
    !['detailed', 'compact'].includes(reporting.localFormat) ||
    typeof reporting.localJson !== 'boolean' ||
    typeof artifacts?.enabled !== 'boolean' ||
    !Number.isSafeInteger(artifacts.retentionDays) ||
    artifacts.retentionDays < 1 ||
    artifacts.retentionDays > 90 ||
    typeof healing?.enabled !== 'boolean'
  ) {
    throw new Error('Invalid SAST configuration')
  }
  if (healing.enabled) throw new Error('SAST healing is not supported yet')

  setOutput('prComment', reporting.prComment)
  const result = enabled ? summarizeResults(runScan(config)) : { summary: 'Disabled' }
  const ci = env.CI === 'true' || env.GITHUB_ACTIONS || env.GITHUB_OUTPUT || env.RUNNER_TEMP
  if (ci || !enabled) writeSummary(result, artifacts)
  else writeLocalReport(result, config)
} catch (error) {
  if (error instanceof SyntaxError) console.error('Invalid SAST configuration')
  else if (error.code) console.error('SAST I/O error:', error.code)
  else console.error(error.message)
  process.exitCode = 1
}
