const { escapeHtml, readLog, failedOutput, formatLog } = require('./format-ci-logs.cjs')
const { env } = require('node:process')
const { writeFileSync } = require('node:fs')
const { decide, repairHistory, maxAttempts } = require('./repair-policy.cjs')
const commentLimit = 65000
const ciMarker = '<!-- ci-pipeline-report -->'
const healingMarker = '<!-- ci-self-healing-report -->'
const sourceMarker = (sha) => `<!-- repair-source:${sha} -->`
const labels = {
  success: '✅ Passed',
  failure: '❌ Failed',
  skipped: '⏭️ Skipped',
  cancelled: '🚫 Cancelled',
}

const names = {
  install: 'Install dependencies',
  format: 'Check formatting',
  lint: 'Run linter',
  typecheck: 'Type check',
  build: 'Build packages',
  test: 'Run tests',
}

function checkTitle(status, name, durationMs) {
  const elapsed = durationMs == null ? '—' : (durationMs / 1000).toFixed(1) + 's'
  return `${status} · <strong>${escapeHtml(name)}</strong> · ${elapsed}`
}

function render(steps, status, sha, url) {
  const sections = []
  const checks = []
  for (const [id, step] of Object.entries(steps)) {
    const { outcome, outputs = {} } = step
    if (!Object.hasOwn(names, id) && outcome !== 'failure') continue
    const name = names[id] || id
    const durationMs = outputs.durationMs ? Number(outputs.durationMs) : null
    const failed = outcome === 'failure'
    const raw = outcome === 'skipped' ? '' : readLog(outputs.log)
    const log = failed ? failedOutput(raw) : raw
    checks.push({
      id,
      name,
      status: outcome,
      durationMs,
      log: failed ? log.slice(-6000) : undefined,
    })
    sections.push(`<details>
<summary>${checkTitle(labels[outcome], name, durationMs)}</summary>
<pre><code>${formatLog(log, failed)}</code></pre>
</details>`)
  }
  const passed = checks.filter((c) => c.status === 'success').length
  const seconds = checks.reduce((sum, c) => sum + c.durationMs, 0) / 1000
  const header = `${ciMarker}
### 🤖 CI Report
**${labels[status]}** · \`${sha.slice(0, 7)}\` · ⏱️ ${seconds.toFixed(1)}s in checks · ${passed}/${checks.length} passed · [Workflow run](${url})`
  return { checks, body: [header, ...sections].join('\n\n') }
}

module.exports = async function report({ github, context, status, core }) {
  const { repo, runId } = context
  const pr = context.payload.pull_request
  const url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${runId}`
  // Neither the scan nor its upload may affect the repair decision.
  const { sast, sastArtifact, ...steps } = JSON.parse(env.CI_STEPS)
  const result = render(steps, status, pr.head.sha, url)
  const internal = pr.head.repo?.full_name === pr.base.repo.full_name && pr.user.type !== 'Bot'
  const repairs = repairHistory('.', pr.head.sha)
  const parent = repairs[0]
  const data = {
    runId,
    pr: pr.number,
    head: pr.head.sha,
    base: pr.base.sha,
    tested: context.sha,
    internal,
    completedRepairs: repairs.length,
    status,
    checks: result.checks,
  }
  let config = { enabled: false }
  if (internal && status === 'failure') {
    // A PR must not opt itself into healing. The first rollout has no base config yet.
    try {
      const { data: file } = await github.rest.repos.getContent({
        ...repo,
        ref: pr.base.sha,
        path: '.github/healing.json',
      })
      const baseConfig = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'))
      maxAttempts(baseConfig)
      config = baseConfig
    } catch {
      core.warning('Healing disabled because the base configuration is missing or invalid.')
    }
  }
  data.decision = decide(data, repairs.length, config)
  writeFileSync(env.RUNNER_TEMP + '/ci-report.json', JSON.stringify(data))
  core.setOutput('decision', data.decision)
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) return
  return publish(github, context, data.decision, async (upsert, find) => {
    const details = renderSast(sast, sastArtifact, url)
    if (details && result.body.length + details.length + 2 <= commentLimit) {
      result.body += '\n\n' + details
    }
    await upsert(ciMarker, result.body)
    if (!parent) return

    // Only the follow-up run for this exact repair may replace its status header.
    const existing = find(healingMarker)
    const source = sourceMarker(parent)
    if (!existing?.body.includes(source)) return
    const outcome =
      status === 'success'
        ? '✅ Self-healed'
        : data.decision === 'heal'
          ? '🔄 Repair failed CI · retrying'
          : '❌ Repair failed CI · needs human review'
    const verification = `[Verification run](${url}) · \`${pr.head.sha.slice(0, 7)}\``
    await upsert(
      healingMarker,
      healingHeader(outcome, verification) + existing.body.slice(existing.body.indexOf(source))
    )
  })
}

async function publish(github, context, state, writeReports) {
  const { repo } = context
  const pr = context.payload.pull_request
  const issue = { ...repo, issue_number: pr.number }
  const { issues, pulls } = github.rest
  const comments = await github.paginate(issues.listComments, { ...issue, per_page: 100 })
  const find = (marker) =>
    comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(marker))
  const { data: current } = await pulls.get({ ...repo, pull_number: pr.number })
  if (current.head.sha !== pr.head.sha || current.state !== 'open') return false
  await updateLabels(issues, issue, current, state)
  async function upsert(marker, body) {
    if (body.length > commentLimit) throw Error('Report exceeds comment budget')
    const existing = find(marker)
    if (existing?.body === body) return
    if (existing) await issues.updateComment({ ...repo, comment_id: existing.id, body })
    else await issues.createComment({ ...issue, body })
  }
  await writeReports(upsert, find)
  return true
}

async function updateLabels(issues, issue, current, state) {
  for (const name of ['self-healed', 'needs-human']) {
    const present = current.labels.some((l) => l.name === name)
    if (present && name !== state) await issues.removeLabel({ ...issue, name })
    if (!present && name === state) await issues.addLabels({ ...issue, labels: [name] })
  }
}

function healingHeader(outcome, detail) {
  return `${healingMarker}
### 🔧 Self-Healing Report

**${outcome}** · ${detail}

`
}

// Keep agent text and file names literal inside GitHub Markdown tables.
function literal(value) {
  return escapeHtml(
    String(value ?? '—')
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 400)
  ).replace(/[\\`*_{}[\]()|~!@#]/g, (c) => `&#${c.charCodeAt(0)};`)
}

function table(columns, rows) {
  const row = (cells) => '| ' + cells.join(' | ') + ' |'
  let body = row(columns) + '\n' + row(columns.map(() => '---'))
  for (const cells of rows) {
    const line = row(cells.map(literal))
    if (body.length + line.length > 8000)
      return body + '\n\nSee the trace artifact for the full list.'
    body += '\n' + line
  }
  return body
}

function section(title, columns, rows, footer = '') {
  if (!rows.length) return ''
  return `<details>\n<summary>${title}</summary>\n\n${table(columns, rows)}${footer}\n\n</details>`
}

const duration = (ms) => (ms == null ? '—' : ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(2) + ' s')
const count = (n) => (n == null ? '—' : n.toLocaleString('en-US'))

function renderSast(scan, upload, runUrl) {
  const outputs = scan?.outputs ?? {}
  if (outputs.prComment === 'false') return ''

  const ms = outputs.durationMs ? Number(outputs.durationMs) : null
  const durationMs = Number.isFinite(ms) && ms >= 0 ? ms : null
  const title = (status) => checkTitle(status, 'SAST (Semgrep)', durationMs)
  const summary = scan?.outcome === 'success' && outputs.summary
  if (summary === 'Disabled') return title('⏭️ Disabled')
  if (!summary) return `${title('⚠️ Scan unavailable')} · see workflow run`

  const line = `${title('⚠️ Summary only')}\n\n${literal(summary)}`
  if (!outputs.metrics) return line

  try {
    const metrics = JSON.parse(outputs.metrics)
    if (!['full', 'partial'].includes(metrics.status)) return line
    const status = metrics.status === 'partial' ? '⚠️ Partial scan' : '✅ Full scan'
    const breakdown = (counts) =>
      Object.entries(counts)
        .map(([label, total]) => `${label} ${total}`)
        .join(', ') || '—'

    const rows = [
      ['Semgrep version', metrics.version],
      ['Rulesets', metrics.rulesets.join(', ')],
      ['Files scanned', metrics.files],
      ['Findings', metrics.findings],
      ['By severity', breakdown(metrics.severities)],
      ['Scan issues', metrics.scanIssues],
      ['Issue types', breakdown(metrics.issueTypes)],
      ['Skipped rules', metrics.skippedRules],
      ['Scan duration', metrics.scanSeconds == null ? '—' : metrics.scanSeconds.toFixed(2) + ' s'],
      ['Step duration', duration(durationMs)],
    ]

    const id = upload?.outputs?.['artifact-id']
    let footer = ''
    if (upload?.outcome === 'success' && /^\d+$/.test(id)) {
      footer = `\n\n[Download SAST report](${runUrl}/artifacts/${id})`
    } else if (upload?.outcome === 'failure') {
      footer = '\n\nSAST report upload failed · see workflow run'
    } else if (outputs.artifactReady === 'false') {
      footer = '\n\nSAST report could not be written · see workflow run'
    }
    return section(title(status), ['Metric', 'Value'], rows, footer)
  } catch {
    return line
  }
}

function healingReport(r, context) {
  const url = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${context.runId}`
  const ready = r.state === 'ready'
  const outcome = ready
    ? '⏳ Patch validated'
    : r.state === 'skip'
      ? '⏭️ Skipped'
      : '⚠️ Needs human review'
  const detail = ready
    ? 'Awaiting commit and CI'
    : [r.status, r.httpStatus && 'HTTP ' + r.httpStatus].filter(Boolean).map(literal).join(' · ')
  const diagnosis = r.diagnosis ?? {}
  const findings = [
    ['Failure', diagnosis.diagnosis],
    ['Root cause', diagnosis.rootCause],
    ['Proposed change', diagnosis.solution],
    ['Rationale', diagnosis.justification],
  ].filter(([, value]) => value)
  const activity = []
  const tokens = []
  for (const e of r.events ?? []) {
    const attempt = e.attempt || 'Auto'
    if (e.event === 'model.end') {
      activity.push([attempt, 'Model call ' + e.call, e.status ?? e.stop, duration(e.durationMs)])
      const u = e.usage
      if (u)
        tokens.push([
          e.call,
          ...[u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens].map(count),
        ])
    }
    if (e.event === 'tool.end')
      activity.push([
        attempt,
        [e.tool, e.name, e.specialists?.join(', '), e.path].filter(Boolean).join(' '),
        e.status,
        duration(e.durationMs),
      ])
  }
  const files = r.changes.map((c) => c.path)
  const parts = [
    `Source \`${r.head.slice(0, 7)}\` · [Healing run and artifacts](${url})`,
    '**Summary** · ' + literal(r.summary),
    files.length
      ? '**Repair patch** · ' +
        count(r.lines) +
        ' changed lines\n' +
        files.map((path) => '- ' + literal(path)).join('\n')
      : '**No patch to commit**',
    table(
      ['Total time', 'Repair attempt', 'Model calls', 'Tool calls', 'Tokens'],
      [
        [
          duration(r.durationMs),
          r.attempt + '/' + r.maxAttempts,
          r.maxModelCalls ? count(r.calls) + '/' + count(r.maxModelCalls) : count(r.calls),
          count(r.tools),
          count(r.tokens),
        ],
      ]
    ),
    `Agent **${duration(r.agentMs)}**`,
    [
      r.agentMode && 'Agent mode ' + literal(r.agentMode),
      r.model && 'Model ' + literal(r.model),
      r.thinking && 'Thinking ' + literal(r.thinking),
      'Auto-fix ' + (r.autoFix ? 'on' : 'off'),
    ]
      .filter(Boolean)
      .join(' · '),
    section('Agent diagnosis', ['Finding', 'Agent explanation'], findings),
    section('Agent activity', ['Attempt', 'Action', 'Result', 'Time'], activity),
    section(
      'Token usage',
      ['Call', 'Input', 'Output', 'Cache read', 'Cache write', 'Total'],
      tokens
    ),
  ]
  return (
    healingHeader(outcome, detail) +
    sourceMarker(r.head) +
    '\n\n' +
    parts.filter(Boolean).join('\n\n')
  )
}

module.exports.annotate = ({ github, context, result }) =>
  publish(github, context, result.state, (upsert) =>
    upsert(healingMarker, healingReport(result, context))
  )
