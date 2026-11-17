/**
 * dsh-memory-inject — the renderer (pure: snapshot in, prompt text out).
 *
 * Segment order is fixed and mirrors `dsh-memory-evolve`'s `renderSnapshot`:
 *
 *   1. session identity        (only when the assembly carries a session id)
 *   2. long-term memory track  (`memory`)
 *   3. user profile track      (`user`)
 *   4. project KEY track       (`key`, branch-filtered when los-memory says so)
 *   5. reading hints + turn-end discipline + no-timestamp rule  ← ALWAYS
 *   6. review reminder         (ledger-driven; renders only when the daily job says due)
 *
 * Two invariants the tests pin down:
 *   - **Empty never renders a heading.** A track with no entries contributes
 *     nothing; an empty `## 用户档案` would read as "the user has no profile"
 *     when the truth is "this snapshot does not cover it".
 *   - **Truncation is whole-entry.** Budget pressure drops trailing entries and
 *     records how many; it never emits half a line (a half `[id]` is a broken
 *     expand handle, i.e. actively misleading).
 *
 * @module dsh-memory-inject/render
 */

import { TEXT, fmt, sanitizeSnapshotBody } from './text.js'
import { reviewLine, reviewStatus } from './review.js'

/** Canonical segment order (also the set of names `meta.segments` can contain). */
export const SEGMENT_ORDER = ['session', 'memory', 'user', 'key', 'discipline', 'review']

/** @returns {boolean} true when `value` is a plain object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @returns {boolean} true when the degraded list names `flag`. */
function degradedHas(snapshot, flag) {
  const degraded = snapshot?.degraded
  return Array.isArray(degraded) && degraded.includes(flag)
}

/**
 * Track view: entries + the mode the data source chose for it.
 * @param {unknown} track - `snapshot.tracks[name]`.
 * @returns {{mode: 'summary'|'full', entries: object[], count: number|null, branchFiltered: boolean|null}}
 */
export function readTrack(track) {
  const source = isObject(track) ? track : {}
  const entries = Array.isArray(source.entries) ? source.entries.filter((entry) => isObject(entry)) : []
  return {
    mode: source.mode === 'full' ? 'full' : 'summary',
    entries,
    count: Number.isInteger(source.count) ? source.count : null,
    branchFiltered: typeof source.branch_filtered === 'boolean' ? source.branch_filtered : null,
  }
}

/**
 * Whether an entry carries a body of its own.
 *
 * The headline rule for this renderer: **the heading must describe what is
 * really below it**. A "full" heading over a one-line summary tells the model
 * "you already have the whole entry" and it will never `expand` — silently
 * losing the body. So headings are chosen per track from the data
 * ({@link hasBodies}), never from the payload's `mode` flag:
 * `mode` is los-memory's *track size* judgement ("would the whole track have
 * fit"), and los-memory deliberately never ships bodies ("正文不返回，省 token，
 * 全文走 expand" — commit 150e2b8), so with today's contract every track is
 * summary-shaped and every bullet keeps its `[id]` expand handle.
 * @param {object} entry - `{ id, summary, content? }`.
 * @returns {boolean} true when the entry carries its own body text.
 */
export function hasBody(entry) {
  return typeof entry?.content === 'string' && entry.content.trim().length > 0
}

/**
 * One entry as a bullet, plus whether it was rendered from a body.
 * @param {object} entry - `{ id, summary, content? }`.
 * @returns {{line: string|null, body: boolean}} the bullet, or null when the entry carries nothing renderable.
 */
function entryBullet(entry) {
  const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : null
  const summary = typeof entry.summary === 'string' ? entry.summary.trim() : ''
  if (hasBody(entry)) return { line: `- ${entry.content.trim()}`, body: true }
  if (id === null || summary.length === 0) return { line: null, body: false }
  return { line: `- [${id}] ${summary}`, body: false }
}

/**
 * One-line notice for un-adjudicated conflicts, or ``null`` when there are none.
 *
 * Reads ``snapshot.conflicts`` (los-memory ``mem snapshot`` ≥ 2026-11-14): a count
 * plus up to ten ids. Anything unexpected (missing field, wrong types, count 0)
 * renders nothing — a notice is a fact about the ledger, never a guess, and an
 * empty notice must not read as "no conflicts exist" when the field is unknown.
 * @param {object|null} snapshot - validated snapshot.
 * @returns {string|null}
 */
function conflictLine(snapshot) {
  const conflicts = snapshot?.conflicts
  if (!isObject(conflicts)) return null
  const open = conflicts.open
  if (!Number.isInteger(open) || open <= 0) return null
  const ids = Array.isArray(conflicts.ids)
    ? conflicts.ids.filter((id) => typeof id === 'string' && /^conflict-\d+$/.test(id))
    : []
  return fmt(TEXT.conflictNotice, { count: open, ids: ids.length > 0 ? ids.join(', ') : '(用 mem conflicts 查看)' })
}

/**
 * Render the snapshot body.
 *
 * @param {object} options
 * @param {object} options.config - resolved plugin config.
 * @param {object|null} options.snapshot - validated snapshot, or null when acquisition failed.
 * @param {string|null} [options.sessionId] - assembly's session id (`context.agent.session.id`).
 * @param {string|null} [options.cwd] - assembly's project dir (`context.agent.session.header.cwd`).
 * @param {string|null} [options.origin] - session origin (`subagent` gets the restrained turn-end line).
 * @param {object|null} [options.reviewState] - parsed `review-state.json` (see `lib/review.js`).
 * @returns {{text: string, meta: object}} prompt text + render telemetry.
 */
export function renderSnapshotBody({ config, snapshot, sessionId = null, cwd = null, origin = null, reviewState = null }) {
  const parts = []
  const segments = []
  const modes = {}
  const entriesRendered = { memory: 0, user: 0, key: 0 }
  const truncated = { memory: 0, user: 0, key: 0 }
  const degraded = Array.isArray(snapshot?.degraded) ? snapshot.degraded.filter((item) => typeof item === 'string') : []
  const isSubagent = origin === 'subagent'
  const bodiesInjected = { memory: 0, user: 0, key: 0 }
  /** Per-segment rendered lengths — the ledger answers "did size grow in memory or KEY?" */
  const blockChars = {}

  // ---- 1. session identity -------------------------------------------------
  let sessionBlock = ''
  if (typeof sessionId === 'string' && sessionId.length > 0) {
    sessionBlock = `${TEXT.sessionHead}\n${fmt(TEXT.sessionId, { id: sessionId })}`
    parts.push(sessionBlock)
    blockChars.session = sessionBlock.length
    segments.push('session')
  }

  // ---- 5. discipline (always on: the fail-open half) -----------------------
  const branch = typeof snapshot?.branch === 'string' && snapshot.branch.length > 0 ? snapshot.branch : null
  const disciplineLines = [
    conflictLine(snapshot),
    TEXT.readHint,
    branch === null ? null : fmt(TEXT.branchHint, { branch }),
    isSubagent ? TEXT.turnEndSubagent : TEXT.turnEnd,
    TEXT.noTimestamp,
  ].filter((line) => line !== null && line !== undefined)
  const disciplineBlock = `${TEXT.section}\n${disciplineLines.join('\n')}`
  const reviewBlock = config.reviewReminder === true
    ? (reviewLine({ state: reviewState, now: new Date(), text: TEXT.reviewDue }) ?? '')
    : ''

  // ---- 6. review reminder (ledger-driven, never self-counted) --------------
  // The due decision is made by the daily lifecycle job (ledger facts), not by
  // counting renders here: a render is not a turn, and a reminder that fires
  // early teaches the model to ignore the next one. Missing state ⇒ no line.
  const reservedChars = [sessionBlock, disciplineBlock, reviewBlock]
    .filter((block) => block.length > 0)
    .reduce((sum, block) => sum + block.length + 2, 0)
  let budget = config.maxChars - reservedChars

  const tracks = isObject(snapshot?.tracks) ? snapshot.tracks : {}

  /**
   * Render one track within the remaining budget.
   * @param {'memory'|'user'|'key'} name - track name.
   * @param {(track: object, withBodies: boolean) => string} headFor - heading picker
   *   (branch aware; `withBodies` says whether any body will actually appear).
   */
  const renderTrack = (name, headFor) => {
    const track = readTrack(tracks[name])
    // No entries ⇒ no mode to report: a "summary" here would claim a rendering
    // decision that never happened (visible in the ledger as a false fact).
    if (track.entries.length === 0) return
    modes[name] = track.mode
    const withBodies = track.entries.some(hasBody)
    const head = headFor(track, withBodies)
    const considered = track.entries.slice(0, config.maxEntries)
    const lines = []
    let remaining = budget - (head.length + 1)
    for (const entry of considered) {
      const { line, body } = entryBullet(entry)
      if (line === null) continue
      if (remaining - (line.length + 1) < 0) break
      remaining -= line.length + 1
      lines.push(line)
      if (body) bodiesInjected[name] += 1
    }
    if (lines.length === 0) {
      // Budget exhausted before the first entry — record the whole track as
      // dropped rather than emitting a heading with nothing under it.
      truncated[name] = track.entries.length
      return
    }
    const block = `${head}\n${lines.join('\n')}`
    parts.push(block)
    blockChars[name] = block.length
    segments.push(name)
    entriesRendered[name] = lines.length
    truncated[name] = track.entries.length - lines.length
    budget -= block.length + 2
  }

  // ---- 2. long-term memory -------------------------------------------------
  renderTrack('memory', (track, withBodies) => withBodies ? TEXT.memoryHeadFull : TEXT.memoryHeadSummary)

  // ---- 3. user profile -----------------------------------------------------
  renderTrack('user', (track, withBodies) => withBodies ? TEXT.userHeadFull : TEXT.userHeadSummary)

  // ---- 4. project KEY track ----------------------------------------------
  // Needs the session's project dir; without it every project would look alike,
  // so the track is skipped and reported (never guessed from process.cwd() —
  // that is the host process, not the session's project).
  const keyEnabled = config.injectKeyTrack === true && typeof cwd === 'string' && cwd.length > 0
  if (config.injectKeyTrack === true && !keyEnabled && !degraded.includes('cwd_unresolved')) {
    degraded.push('cwd_unresolved')
  }
  if (keyEnabled) {
    renderTrack('key', (track, withBodies) => {
      // "Unfiltered" is a data-source statement, not our guess: either
      // los-memory said the branch was unresolved, or it explicitly reported
      // `branch_filtered:false` with no branch — both mean "you are seeing
      // every branch's entries", which the heading must say out loud.
      const unfiltered = degradedHas(snapshot, 'branch_unresolved')
        || (track.branchFiltered === false && branch === null)
      if (unfiltered) {
        return withBodies ? TEXT.keyFullUnfilteredHead : TEXT.keySummaryUnfilteredHead
      }
      if (branch !== null && track.branchFiltered !== false) {
        const template = withBodies ? TEXT.keyFullBranchHead : TEXT.keySummaryBranchHead
        return fmt(template, { branch })
      }
      return withBodies ? TEXT.keyFullHead : TEXT.keySummaryHead
    })
  }

  // Discipline goes after the memory tracks (evolve's order) and before the
  // review segment.
  parts.push(disciplineBlock)
  blockChars.discipline = disciplineBlock.length
  segments.push('discipline')
  if (reviewBlock.length > 0) {
    parts.push(reviewBlock)
    blockChars.review = reviewBlock.length
    segments.push('review')
  }

  const text = sanitizeSnapshotBody(parts.join('\n\n'))
  return {
    text,
    meta: {
      segments,
      modes,
      entries: entriesRendered,
      truncated,
      degraded,
      // How many bullets came from a real body (0 with today's contract — bodies
      // never travel; every bullet is a summary + expand handle).
      bodiesInjected,
      keyTrack: keyEnabled ? 'injected' : config.injectKeyTrack === true ? 'skipped:cwd_unresolved' : 'disabled',
      reviewReminder: reviewStatus({ enabled: config.reviewReminder, state: reviewState }),
      branch,
      // total + one entry per rendered segment (0 when a segment is absent).
      chars: {
        total: text.length,
        session: blockChars.session ?? 0,
        memory: blockChars.memory ?? 0,
        user: blockChars.user ?? 0,
        key: blockChars.key ?? 0,
        discipline: blockChars.discipline ?? 0,
        review: blockChars.review ?? 0,
      },
    },
  }
}
