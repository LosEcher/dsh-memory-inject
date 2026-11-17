/**
 * review.js — the review-due line, driven by a **ledger** instead of a counter.
 *
 * History: evolve carried a sticky counter ("every N turns, remind the model to
 * review memory"). It cannot be replaced by counting renders here — a render is
 * not a turn (subagents and parallel sessions inflate it), and a self-counted
 * reminder that fires early is worse than no reminder at all.
 *
 * So the due decision is made **outside** the injection surface, by the job that
 * already reads the ledger daily (`los-memory/scripts/lifecycle_metrics.py`), and
 * written to one small file:
 *
 *   ~/.dsh/memory-inject/review-state.json
 *   {"schema":1,"generatedAt":"…","lastReviewedAt":"…|null","dueAt":"…|null",
 *    "due":true,"findings":{"sameSlotMultiActive":0,"supersedesEdgeUnresolved":0,
 *    "deprecated":9},"reviewIntervalDays":30}
 *
 * Three-state discipline: file missing / unparsable ⇒ render **nothing** (and say
 * so in `meta.reviewReminder`), never "due". A reminder that is wrong about being
 * due teaches the model to ignore the next one.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const SCHEMA_VERSION = 1
export const STATE_PATH = join(homedir(), '.dsh', 'memory-inject', 'review-state.json')

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** Parse the state file. Anything unexpected ⇒ null (treated as "no state"). */
export function parseReviewState(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  if (raw.schema !== SCHEMA_VERSION) return null
  const findings = raw.findings && typeof raw.findings === 'object' ? raw.findings : {}
  return {
    generatedAt: str(raw.generatedAt),
    lastReviewedAt: str(raw.lastReviewedAt),
    dueAt: str(raw.dueAt),
    // `due` must be an explicit boolean: `undefined` is not "false", it is "nobody said".
    due: raw.due === true,
    findings: {
      sameSlotMultiActive: num(findings.sameSlotMultiActive),
      supersedesEdgeUnresolved: num(findings.supersedesEdgeUnresolved),
      deprecated: num(findings.deprecated),
    },
    reviewIntervalDays: num(raw.reviewIntervalDays),
  }
}

/** Read + parse; unreadable or missing ⇒ null (named reason lives in the caller). */
export function readReviewState({ path = STATE_PATH, readFile = readFileSync } = {}) {
  try {
    return parseReviewState(readFile(path, 'utf8'))
  } catch {
    return null
  }
}

/** "X 天前" — a word, not a raw timestamp (V1). */
export function agoWords(iso, now = new Date()) {
  const t = Date.parse(String(iso ?? ''))
  if (!Number.isFinite(t)) return null
  const days = Math.floor(Math.max(0, now.getTime() - t) / 86_400_000)
  if (days <= 0) return '今天'
  return `${days} 天前`
}

/**
 * The reminder line, or null when nothing may be claimed.
 *
 * @returns {string|null}
 */
export function reviewLine({ state, now = new Date(), text } = {}) {
  if (!state || state.due !== true) return null
  const findings = state.findings ?? {}
  const actionable = (findings.sameSlotMultiActive ?? 0) + (findings.supersedesEdgeUnresolved ?? 0)
  const last = state.lastReviewedAt ? agoWords(state.lastReviewedAt, now) : null
  const tpl = text ?? ''
  return tpl
    .replaceAll('{last}', last ?? '没有记录')
    .replaceAll('{actionable}', String(actionable))
    .replaceAll('{deprecated}', String(findings.deprecated ?? 0))
}

/** Why the line is absent — one of off / no-state / not-due / due. */
export function reviewStatus({ enabled, state } = {}) {
  if (enabled !== true) return 'off'
  if (!state) return 'no-state'
  return state.due === true ? 'due' : 'not-due'
}
