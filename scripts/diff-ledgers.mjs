#!/usr/bin/env node
/**
 * diff-ledgers — read-only comparison of the **evolve** injection ledger against
 * this plugin's render ledger, per session.
 *
 * Why it exists: during the shadow phase both plugins can run next to each
 * other, so "did the new renderer reproduce what evolve injected?" must be a
 * mechanical question, not an impression. Both files are append-only JSONL with
 * the same field names (`entries{memory,user,key}`, `chars{total,key,memory,user}`,
 * `renderHash`), so the comparison is a join on `sessionId` + the latest row on
 * each side.
 *
 * Three-state exit (same contract as every other gate in this workspace):
 *   0  both sides read, every shared session within tolerance
 *   1  at least one shared session outside tolerance (each printed)
 *   2  unjudgeable — a ledger file is missing/unreadable, or has no parseable
 *      rows. **Not** a pass: "I could not look" is not "it matches".
 *
 * Tolerance (Lead-frozen defaults): entries ±5%, chars −20%%..+10%. The
 * asymmetric char window is deliberate — we render summaries plus budget cuts,
 * so being *smaller* is expected; being bigger would mean we inject more than
 * evolve did.
 *
 * Usage:
 *   node scripts/diff-ledgers.mjs                       # current month, default paths
 *   node scripts/diff-ledgers.mjs --month 2026-11 --json
 *   node scripts/diff-ledgers.mjs --evolve /tmp/a.jsonl --ours /tmp/b.jsonl --top 5
 *
 * Sessions present on only one side are printed as `one-sided` and do **not**
 * change the exit code: a session that started after evolve was switched off
 * has no evolve row by construction, and treating that as drift would make the
 * gate red forever.
 */

import { existsSync, realpathSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Default tolerances (relative to the evolve side). */
export const DEFAULT_TOLERANCE = Object.freeze({
  /** |ours − evolve| / evolve ≤ 5% */
  entries: 0.05,
  /** ours / evolve − 1 within [charsLow, charsHigh] */
  charsLow: -0.2,
  charsHigh: 0.1,
})

/** `YYYY-MM` (local time — these ledgers are read by humans). */
export function monthKey(ts = Date.now()) {
  const date = new Date(ts)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/** Default evolve ledger path for a month. */
export function defaultEvolvePath(month = monthKey()) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'memories', 'events', `injections-${month}.jsonl`)
}

/** Default path of this plugin's ledger for a month. */
export function defaultOursPath(month = monthKey()) {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'memory-inject', `renders-${month}.jsonl`)
}

/**
 * Parse one JSONL ledger.
 * @param {string} text - file content.
 * @returns {{rows: object[], badLines: number, total: number}}
 */
export function parseLedger(text) {
  const rows = []
  let badLines = 0
  let total = 0
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    total += 1
    try {
      const parsed = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        badLines += 1
        continue
      }
      rows.push(parsed)
    } catch {
      badLines += 1
    }
  }
  return { rows, badLines, total }
}

const sum = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/**
 * Collapse rows to the latest row per session (both ledgers append over time;
 * only the newest state of a session is comparable).
 * @param {object[]} rows - parsed ledger rows.
 * @returns {Map<string, {sessionId: string, entries: number, chars: number, ts: string|null, rows: number}>}
 */
export function latestBySession(rows) {
  const map = new Map()
  for (const row of rows) {
    const sessionId = typeof row.sessionId === 'string' && row.sessionId.length > 0 ? row.sessionId : '(none)'
    const current = map.get(sessionId)
    const ts = typeof row.ts === 'string' ? row.ts : null
    if (current !== undefined && current.ts !== null && ts !== null && ts < current.ts) continue
    map.set(sessionId, {
      sessionId,
      entries: sum(row.entries?.memory) + sum(row.entries?.user) + sum(row.entries?.key),
      chars: sum(row.chars?.total),
      ts,
      rows: (current?.rows ?? 0) + 1,
    })
  }
  return map
}

/**
 * Compare two aggregated ledgers.
 * @param {object} options
 * @param {Map<string, object>} options.evolve - latest per session (evolve side).
 * @param {Map<string, object>} options.ours - latest per session (our side).
 * @param {{entries: number, charsLow: number, charsHigh: number}} [options.tolerance]
 * @returns {{sessions: object[], violations: object[], oneSided: object[], totals: object}}
 */
export function compareLedgers({ evolve, ours, tolerance = DEFAULT_TOLERANCE }) {
  const sessions = []
  const violations = []
  const oneSided = []
  for (const [sessionId, evolver] of evolve) {
    const mine = ours.get(sessionId)
    if (mine === undefined) {
      oneSided.push({ sessionId, side: 'evolve-only', evolve: evolver })
      continue
    }
    const entriesDelta = evolver.entries === 0
      ? (mine.entries === 0 ? 0 : 1)
      : Math.abs(mine.entries - evolver.entries) / evolver.entries
    const charsRatio = evolver.chars === 0
      ? (mine.chars === 0 ? 0 : Number.POSITIVE_INFINITY)
      : mine.chars / evolver.chars - 1
    const entryOk = evolver.entries === 0 ? mine.entries === 0 : entriesDelta <= tolerance.entries
    const charOk = evolver.chars === 0
      ? mine.chars === 0
      : charsRatio >= tolerance.charsLow && charsRatio <= tolerance.charsHigh
    const ok = entryOk && charOk
    const entry = {
      sessionId,
      evolve: { entries: evolver.entries, chars: evolver.chars },
      ours: { entries: mine.entries, chars: mine.chars },
      entriesDelta,
      charsRatio,
      ok,
      reasons: [
        entryOk ? null : `条目数差异 ${(entriesDelta * 100).toFixed(1)}% > ${(tolerance.entries * 100).toFixed(0)}%`,
        charOk ? null : `字符数差异 ${(charsRatio * 100).toFixed(1)}% 不在 [${(tolerance.charsLow * 100).toFixed(0)}%, +${(tolerance.charsHigh * 100).toFixed(0)}%]`,
      ].filter(Boolean),
    }
    sessions.push(entry)
    if (!ok) violations.push(entry)
  }
  for (const [sessionId, mine] of ours) {
    if (!evolve.has(sessionId)) oneSided.push({ sessionId, side: 'ours-only', ours: mine })
  }
  const totals = {
    evolveSessions: evolve.size,
    ourSessions: ours.size,
    shared: sessions.length,
    oneSided: oneSided.length,
    violations: violations.length,
    evolveEntries: [...evolve.values()].reduce((acc, item) => acc + item.entries, 0),
    ourEntries: [...ours.values()].reduce((acc, item) => acc + item.entries, 0),
    evolveChars: [...evolve.values()].reduce((acc, item) => acc + item.chars, 0),
    ourChars: [...ours.values()].reduce((acc, item) => acc + item.chars, 0),
  }
  return { sessions, violations, oneSided, totals }
}

/** Render the human table. */
export function formatReport(result, { top = 10 } = {}) {
  const lines = []
  const pad = (value, width) => String(value).padEnd(width)
  lines.push(`${pad('session', 14)}${pad('evolve(E/C)', 20)}${pad('ours(E/C)', 20)}${pad('Δentries', 10)}${pad('Δchars', 10)}verdict`)
  const sorted = [...result.sessions].sort((a, b) => Math.abs(b.charsRatio) - Math.abs(a.charsRatio))
  for (const item of sorted.slice(0, top)) {
    lines.push(
      `${pad(item.sessionId.slice(0, 12), 14)}`
      + `${pad(`${item.evolve.entries}/${item.evolve.chars}`, 20)}`
      + `${pad(`${item.ours.entries}/${item.ours.chars}`, 20)}`
      + `${pad(`${(item.entriesDelta * 100).toFixed(1)}%`, 10)}`
      + `${pad(`${(item.charsRatio * 100).toFixed(1)}%`, 10)}`
      + `${item.ok ? 'ok' : `OVER (${item.reasons.join('; ')})`}`,
    )
  }
  if (sorted.length > top) lines.push(`… ${sorted.length - top} more session(s) not shown（--top 调整）`)
  // One-sided sessions are summed, never echoed in full: the evolve ledger has
  // hundreds of sessions per month and a gate that prints them all is unreadable
  // (and gets skimmed, which is worse than a red line nobody reads).
  const bySide = { 'evolve-only': 0, 'ours-only': 0 }
  for (const item of result.oneSided) bySide[item.side] += 1
  if (result.oneSided.length > 0) {
    lines.push(`one-sided: ${result.oneSided.length} session(s) （evolve-only ${bySide['evolve-only']} / ours-only ${bySide['ours-only']}，不计入判定）`)
    for (const item of result.oneSided.slice(0, Math.min(3, top))) {
      lines.push(`  · ${item.sessionId.slice(0, 16)} 仅 ${item.side} 有行`)
    }
    if (result.oneSided.length > Math.min(3, top)) lines.push('  · …（其余省略）')
  }
  const t = result.totals
  lines.push(
    `totals: sessions evolve=${t.evolveSessions} ours=${t.ourSessions} shared=${t.shared} one-sided=${t.oneSided}`
    + ` · entries evolve=${t.evolveEntries} ours=${t.ourEntries}`
    + ` · chars evolve=${t.evolveChars} ours=${t.ourChars}`
    + ` · violations=${t.violations}`,
  )
  return lines.join('\n')
}

/** Read + parse one side; returns `{ok:false, error}` when unjudgeable. */
function readSide(path, label) {
  if (!existsSync(path)) return { ok: false, error: `${label} 台账不存在：${path}` }
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { ok: false, error: `${label} 台账读不了：${error instanceof Error ? error.message : String(error)}` }
  }
  const parsed = parseLedger(text)
  if (parsed.rows.length === 0) {
    return { ok: false, error: `${label} 台账没有可解析的行（${parsed.badLines}/${parsed.total} 行坏）` }
  }
  return { ok: true, ...parsed }
}

/** Read one `--flag value` pair. */
function flag(argv, name, fallback = null) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return fallback
  return value
}

/** CLI entry point. @returns {number} exit code. */
export function main(argv = process.argv.slice(2)) {
  const month = flag(argv, 'month', monthKey())
  const evolvePath = resolve(flag(argv, 'evolve', defaultEvolvePath(month)))
  const oursPath = resolve(flag(argv, 'ours', defaultOursPath(month)))
  const top = Number(flag(argv, 'top', '10'))
  const tolerance = {
    entries: Number(flag(argv, 'entries-tol', String(DEFAULT_TOLERANCE.entries))),
    charsLow: Number(flag(argv, 'chars-low', String(DEFAULT_TOLERANCE.charsLow))),
    charsHigh: Number(flag(argv, 'chars-high', String(DEFAULT_TOLERANCE.charsHigh))),
  }
  const asJson = argv.includes('--json')

  const evolveRead = readSide(evolvePath, 'evolve')
  const oursRead = readSide(oursPath, 'ours')
  if (!evolveRead.ok || !oursRead.ok) {
    const errors = [evolveRead.error, oursRead.error].filter(Boolean)
    if (asJson) console.log(JSON.stringify({ verdict: 'unjudgeable', errors }, null, 2))
    else console.error(`diff-ledgers: 判不了 —— ${errors.join('；')}`)
    return 2
  }

  const result = compareLedgers({
    evolve: latestBySession(evolveRead.rows),
    ours: latestBySession(oursRead.rows),
    tolerance,
  })
  const exitCode = result.violations.length > 0 ? 1 : 0

  if (asJson) {
    console.log(JSON.stringify({ verdict: exitCode === 0 ? 'ok' : 'over-tolerance', exitCode, tolerance, ...result }, null, 2))
  } else {
    console.log(formatReport(result, { top }))
    if (result.violations.length > 0) {
      console.log('\nviolations:')
      for (const item of result.violations) console.log(`- ${item.sessionId}: ${item.reasons.join('；')}`)
    }
  }
  return exitCode
}

/** Run as CLI (realpath both sides: symlinked checkouts must still execute). */
function isMain() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) process.exit(main())
