import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { env } from 'node:process'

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

function summarizeResults(report) {
  const { results, errors, paths, skipped_rules: skipped = [] } = report ?? {}
  const files = paths?.scanned

  if (![results, errors, files, skipped].every(Array.isArray) || !files.length) {
    throw new Error('Invalid Semgrep report or no files scanned')
  }

  const levels = ['CRITICAL', 'HIGH', 'ERROR', 'MEDIUM', 'WARNING', 'LOW', 'INFO']
  const counts = {}

  for (const finding of results) {
    const severity = finding?.extra?.severity
    const level = levels.includes(severity) ? severity : 'OTHER'
    counts[level] = (counts[level] ?? 0) + 1
  }

  const breakdown = [...levels, 'OTHER']
    .filter((level) => counts[level])
    .map((level) => `${level} ${counts[level]}`)
    .join(', ')

  const seconds = report.time?.profiling_times?.total_time

  return [
    errors.length || skipped.length ? 'Partial scan' : 'Full scan',
    `Files ${files.length}`,
    `Findings ${results.length}` + (breakdown ? ` (${breakdown})` : ''),
    errors.length && `Scan issues ${errors.length}`,
    skipped.length && `Skipped rules ${skipped.length}`,
    Number.isFinite(seconds) && seconds >= 0 && `Scan ${seconds.toFixed(2)} s`,
  ]
    .filter(Boolean)
    .join(' · ')
}

function writeSummary(summary) {
  console.log(summary)

  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `summary=${summary}\n`)
  }
}

try {
  const config = JSON.parse(readFileSync(new URL('../sast/config.json', import.meta.url), 'utf8'))
  if (typeof config?.enabled !== 'boolean') throw new Error('Invalid SAST configuration')
  writeSummary(config.enabled ? summarizeResults(runScan(config)) : 'Disabled')
} catch (error) {
  if (error instanceof SyntaxError) console.error('Invalid SAST configuration')
  else if (error.code) console.error('SAST I/O error:', error.code)
  else console.error(error.message)
  process.exitCode = 1
}
