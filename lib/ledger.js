/**
 * dsh-memory-inject — render ledger (`~/.dsh/memory-inject/renders-YYYY-MM.jsonl`).
 *
 * Purpose: the **shadow phase** needs a mechanically diffable record of what this
 * plugin *would* have injected, next to what evolve actually injected. Field
 * names and semantics therefore mirror `dsh-memory-evolve/lib/inject-ledger.js`
 * (`op`, `entries`, `chars`, `keyMode`, `memoryMode`, `renderHash`,
 * `tracks`, `callsSinceLast`, `sampled`) so `scripts/diff-ledgers.mjs` can align
 * the two files by `(sessionId, renderHash)` instead of by prose.
 *
 * Three rules carried over verbatim, because each one was learned the hard way
 * on the evolve side:
 *
 *   1. **One line = one render call, not one injection.** The host calls the
 *      prompt-context provider repeatedly; it materializes only when it thinks
 *      the text changed. Naming the op `snapshot.render` keeps the two apart.
 *   2. **Sampling, not per-call rows.** Identical text ⇒ at most one row per
 *      `DEFAULT_SAMPLE_EVERY` calls; `callsSinceLast` carries the density that
 *      was folded away (`Σ callsSinceLast` = real render calls).
 *   3. **Never throws.** A ledger write must not cost the session its prompt,
 *      but it must not be silent either — the caller logs the failure once.
 *
 * @module dsh-memory-inject/ledger
 */

import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Ledger schema this plugin writes (Lead-frozen for the shadow phase). */
export const RENDER_LEDGER_SCHEMA = 1

/** Writer identity — lets a reader tell which plugin produced a row. */
export const RENDER_LEDGER_SOURCE = 'dsh-memory-inject'

/** Fold identical renders: one row per N unchanged calls (evolve's default). */
export const DEFAULT_SAMPLE_EVERY = 20

/** `<dshHome>` — the host state root (DSH_HOME wins; never a cwd-relative path). */
export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Our ledger directory (`<dshHome>/memory-inject`); never `~/.dsh/memories`. */
export function renderLedgerDir() {
  return join(dshHome(), 'memory-inject')
}

/** `YYYY-MM` in **local** time (the ledger is read by humans, like evolve's). */
export function monthKey(ts = Date.now()) {
  const date = new Date(ts)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

/** Absolute path of the monthly ledger file. */
export function renderLedgerPath(dir, ts = Date.now()) {
  return join(dir, `renders-${monthKey(ts)}.jsonl`)
}

/**
 * Content fingerprint of the rendered body (sha1, first 12 hex chars).
 * Identical shape to evolve's `renderHash`, so the two ledgers align.
 * @param {string} text - rendered snapshot body.
 * @returns {string} 12-char digest.
 */
export function renderHashOf(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 12)
}

/**
 * Build one ledger row. Pure (no IO) so the shape is unit-testable.
 *
 * Fields beyond the Lead's sample: `userMode` (mirrors evolve's schema-2 field),
 * `callsSinceLast`/`sampled` (sampling bookkeeping), and `ok`/`error` — without
 * those two a failed render is indistinguishable from an empty store, which is
 * exactly the "空态 vs 故障态" trap this repo keeps flagging.
 * @param {object} meta - render telemetry.
 * @param {{ts?: number}} [opts]
 * @returns {object} the row to serialize.
 */
export function buildRenderEvent(meta = {}, { ts = Date.now() } = {}) {
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0)
  const budgetNum = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null)
  const entries = meta.entries ?? {}
  const chars = meta.chars ?? {}
  const modeOf = (value) => (value === 'summary' || value === 'full' ? value : null)
  return {
    ts: new Date(ts).toISOString(),
    op: 'snapshot.render',
    schema: RENDER_LEDGER_SCHEMA,
    source: RENDER_LEDGER_SOURCE,
    sessionId: typeof meta.sessionId === 'string' && meta.sessionId.length > 0 ? meta.sessionId : null,
    cwd: typeof meta.cwd === 'string' && meta.cwd.length > 0 ? meta.cwd : null,
    branch: typeof meta.branch === 'string' && meta.branch.length > 0 ? meta.branch : null,
    subagent: meta.subagent === true,
    // The caps that produced this row (2026-12-05). Two profiles now share this
    // ledger with different `maxEntries` (web 600 / desktop 150), so "the
    // injection volume collapsed" can only be judged against the dial that
    // shaped the row. Absent on pre-upgrade rows: readers must treat that as
    // unknown (na), never infer the budget from the character count.
    budget: {
      maxEntries: budgetNum(meta.budget?.maxEntries),
      maxChars: budgetNum(meta.budget?.maxChars),
    },
    entries: {
      memory: num(entries.memory),
      user: num(entries.user),
      key: num(entries.key),
    },
    chars: {
      total: num(chars.total),
      key: num(chars.key),
      memory: num(chars.memory),
      user: num(chars.user),
    },
    keyMode: modeOf(meta.keyMode),
    memoryMode: modeOf(meta.memoryMode),
    userMode: modeOf(meta.userMode),
    renderHash: typeof meta.renderHash === 'string' && /^[0-9a-f]{8,40}$/.test(meta.renderHash) ? meta.renderHash : null,
    callsSinceLast: num(meta.callsSinceLast),
    sampled: meta.sampled === true,
    tracks: {
      // What THIS render contains: daily/project are never part of the snapshot
      // (the discipline segment only tells the model how to read them).
      daily: meta.tracks?.daily === true,
      project: meta.tracks?.project === true,
      key: meta.tracks?.key === true,
    },
    degraded: Array.isArray(meta.degraded) ? meta.degraded.filter((item) => typeof item === 'string') : [],
    truncated: {
      memory: num(meta.truncated?.memory),
      user: num(meta.truncated?.user),
      key: num(meta.truncated?.key),
    },
    mode: meta.mode === 'inject' ? 'inject' : 'shadow',
    ok: meta.ok !== false,
    error: typeof meta.error === 'string' && meta.error.length > 0 ? meta.error : null,
  }
}

/**
 * Create a ledger writer with its own sampling state (no module-level state, so
 * tests cannot leak into each other).
 *
 * @param {object} [options]
 * @param {string} [options.dir] - ledger directory (default {@link renderLedgerDir}).
 * @param {(path: string, line: string) => void} [options.append] - low-level append (tests inject).
 * @param {(path: string) => void} [options.ensureDir] - directory creation (tests inject).
 * @param {() => number} [options.now] - clock (tests drive month rotation/sampling).
 * @param {number} [options.sampleEvery] - unchanged-render sample interval.
 * @returns {{append: (meta: object) => {ok: boolean, skipped?: boolean, path?: string, error?: string}, dir: string}}
 */
export function createRenderLedger({ dir = renderLedgerDir(), append = appendFileSync, ensureDir, now = Date.now, sampleEvery = DEFAULT_SAMPLE_EVERY } = {}) {
  /** @type {Map<string, {hash: string|null, calls: number}>} */
  const sampler = new Map()
  const mkdir = ensureDir ?? ((path) => mkdirSync(path, { recursive: true }))
  const every = Number.isInteger(sampleEvery) && sampleEvery > 0 ? sampleEvery : DEFAULT_SAMPLE_EVERY

  /**
   * Decide whether this call produces a row. Pure memory, no IO.
   * @param {object} meta - render telemetry (needs `sessionId`, `renderHash`).
   * @returns {{record: boolean, sampled: boolean, callsSinceLast: number}}
   */
  const decide = (meta) => {
    const sessionId = typeof meta.sessionId === 'string' && meta.sessionId.length > 0 ? meta.sessionId : '(none)'
    const hash = typeof meta.renderHash === 'string' && /^[0-9a-f]{8,40}$/.test(meta.renderHash) ? meta.renderHash : null
    const state = sampler.get(sessionId) ?? { hash: null, calls: 0 }
    state.calls += 1
    if (hash === null) {
      sampler.set(sessionId, { hash: null, calls: 0 })
      return { record: true, sampled: false, callsSinceLast: 0 }
    }
    const changed = state.hash !== hash
    if (!changed && state.calls < every) {
      sampler.set(sessionId, state)
      return { record: false, sampled: false, callsSinceLast: state.calls }
    }
    const callsSinceLast = state.calls
    sampler.set(sessionId, { hash, calls: 0 })
    return { record: true, sampled: !changed, callsSinceLast }
  }

  return {
    dir,
    /**
     * Append one row (or fold it into the sample counter). **Never throws.**
     * @param {object} meta - render telemetry.
     * @returns {{ok: boolean, skipped?: boolean, path?: string, error?: string, callsSinceLast?: number}}
     */
    append(meta) {
      try {
        const decision = decide(meta)
        if (!decision.record) return { ok: true, skipped: true, callsSinceLast: decision.callsSinceLast }
        const ts = now()
        const path = renderLedgerPath(dir, ts)
        mkdir(dir)
        const event = buildRenderEvent({
          ...meta,
          callsSinceLast: decision.callsSinceLast,
          sampled: decision.sampled,
        }, { ts })
        append(path, `${JSON.stringify(event)}\n`)
        return { ok: true, path, callsSinceLast: decision.callsSinceLast }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/** Best-effort file size (diagnostics only; never a judgement). */
export function ledgerBytes(path) {
  try {
    return statSync(path).size
  } catch {
    return null
  }
}
