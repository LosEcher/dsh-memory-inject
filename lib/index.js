/**
 * dsh-memory-inject — host-only plugin that owns the **system-prompt memory
 * injection face** after `dsh-memory-evolve` is unloaded.
 *
 * Two modes (config `mode`, default `shadow`):
 *
 *   shadow   render + write the render ledger, **never inject**. Registers no
 *            prompt context at all; it listens on the read-only
 *            `system-prompt/assemble` waterfall, returns the assembly untouched,
 *            and records what it *would* have injected. This is how the P4
 *            shadow phase can run next to evolve without touching a prompt.
 *   inject   register `ctx.systemPrompt.context({ name: 'memory:snapshot',
 *            order: 500 })` and inject the rendered text (the seam and order
 *            evolve used, `lib/index.js:1948-1950`), still writing the ledger.
 *
 * Scope: injection only. No agent tool is registered and no tool name is
 * claimed (`memory`, `dtodo`, `skill_manage` belong to other plugins in this
 * migration). Host-only: no client half, no web routes, no settings panel.
 *
 * Fail-open rule: a broken/absent/slow memory service must never cost a session
 * its system prompt. Acquisition failures render the discipline half only
 * (segment 5) and log one reason line. In `shadow` mode an exception may only
 * ever affect the ledger row — the assembly it returns is the one it got.
 *
 * @module dsh-memory-inject
 */

import { resolveConfig } from './config.js'
import { createSnapshotReader } from './snapshot.js'
import { renderSnapshotBody } from './render.js'
import { readReviewState } from './review.js'
import { createRenderLedger, renderHashOf, renderLedgerDir } from './ledger.js'
import { TEXT } from './text.js'

/** Plugin name (the row id in cordis.patch.yml is `dsh-memory-inject`). */
export const name = 'dsh-memory-inject'

/** The only seam this plugin needs. Do not add `tools` — this plugin registers none. */
export const inject = ['systemPrompt']

/** Prompt-context name — identical to evolve's, so a reader can diff the two. */
export const SNAPSHOT_CONTEXT_NAME = 'memory:snapshot'

/** Prompt-context order — identical to evolve's `snapshotOrder` default. */
export const SNAPSHOT_ORDER = 500

/** Host event used by `shadow` mode (read-only: the assembly is passed through). */
export const ASSEMBLE_EVENT = 'system-prompt/assemble'

/**
 * Apply the plugin.
 * @param {object} ctx - cordis plugin context (`systemPrompt` injected).
 * @param {object} [rawConfig] - the row's `config`; unknown keys throw.
 * @param {object} [deps] - test seams: `reader`, `ledger`, `log`, `readerOptions`, `now`.
 * @returns {{config: object, registered: string[], mode: string, render: (context?: object) => {text: string, meta: object}}}
 *   resolved config, the registered prompt-context names (empty in shadow mode),
 *   the effective mode, and a direct renderer (scripts/tests).
 */
export function apply(ctx, rawConfig = {}, deps = {}) {
  const config = resolveConfig(rawConfig)
  const log = typeof deps.log === 'function' ? deps.log : (line) => { console.warn(line) }
  const reader = typeof deps.reader === 'function'
    ? deps.reader
    : createSnapshotReader({ config, log, ...(deps.readerOptions ?? {}) })
  const ledger = deps.ledger !== undefined && deps.ledger !== null
    ? deps.ledger
    : createRenderLedger({ dir: deps.ledgerDir ?? renderLedgerDir(), now: deps.now })
  const registered = []
  let loggedCwdUnresolved = false
  let loggedLedgerFailure = false

  /**
   * Render for one assembly (pure w.r.t. host: reads the snapshot, renders).
   * @param {object} [context] - `AssembleContext` (augmented with `agent`).
   * @returns {{text: string, meta: object, acquisition: object}}
   */
  const renderWithAcquisition = (context) => {
    const agent = context?.agent
    const sessionId = typeof agent?.session?.id === 'string' ? agent.session.id : null
    // cwd comes from the session header (evolve's path, verified in the host
    // sources: `@deepseek-ai/dsh-agent` augments `AssembleContext` with the
    // agent). Never `process.cwd()` — that is the host process, not the session.
    const cwd = typeof agent?.session?.header?.cwd === 'string' && agent.session.header.cwd.length > 0
      ? agent.session.header.cwd
      : null
    const origin = typeof agent?.session?.header?.origin === 'string' ? agent.session.header.origin : null
    const acquisition = reader(cwd)
    // Only read the review state when the switch is on: with the switch off this
    // plugin must not touch a file the reminder feature owns (and a missing file
    // is a legitimate state, not an error worth logging every turn).
    const reviewState = config.reviewReminder === true ? readReviewState() : null
    const rendered = renderSnapshotBody({
      config,
      snapshot: acquisition.ok === true ? acquisition.snapshot : null,
      sessionId,
      cwd,
      origin,
      reviewState,
    })
    if (rendered.meta.degraded.includes('cwd_unresolved') && !loggedCwdUnresolved) {
      loggedCwdUnresolved = true
      log('[dsh-memory-inject] 装配上下文里没有会话 cwd：跳过本项目关键记忆（target=key）轨，置 degraded=cwd_unresolved')
    }
    return { ...rendered, acquisition, sessionId, cwd, origin }
  }

  /**
   * Append one render-ledger row. Never throws; logs the first failure only.
   * @param {{text: string, meta: object, acquisition: object, sessionId: string|null, cwd: string|null, origin: string|null}} rendered
   */
  const record = (rendered) => {
    const meta = rendered.meta
    const result = ledger.append({
      sessionId: rendered.sessionId,
      cwd: rendered.cwd,
      subagent: rendered.origin === 'subagent',
      branch: meta.branch,
      // The dials that shaped this render; observe's bands are keyed by them.
      budget: { maxEntries: config.maxEntries, maxChars: config.maxChars },
      entries: meta.entries,
      chars: {
        total: meta.chars.total,
        key: meta.chars.key,
        memory: meta.chars.memory,
        user: meta.chars.user,
      },
      keyMode: meta.modes.key,
      memoryMode: meta.modes.memory,
      userMode: meta.modes.user,
      renderHash: renderHashOf(rendered.text),
      tracks: {
        // The snapshot never carries daily/project content; only KEY is injected.
        daily: false,
        project: false,
        key: meta.keyTrack === 'injected',
      },
      degraded: meta.degraded,
      truncated: meta.truncated,
      mode: config.mode,
      ok: rendered.acquisition.ok === true,
      error: rendered.acquisition.ok === true ? null : rendered.acquisition.reason,
    })
    if (result.ok !== true && !loggedLedgerFailure) {
      loggedLedgerFailure = true
      log(`[dsh-memory-inject] 渲染台账写入失败（仅提示一次，不影响注入与台账之外的一切）: ${result.error}`)
    }
  }

  /** Direct renderer for scripts/tests. */
  const render = (context) => {
    if (config.enabled !== true) return { text: '', meta: { segments: [], disabled: true } }
    const rendered = renderWithAcquisition(context)
    if (config.mode === 'inject') record(rendered)
    return { text: rendered.text, meta: rendered.meta }
  }

  if (config.enabled !== true) {
    log('[dsh-memory-inject] enabled=false：不注册任何东西（注入面与台账都关闭）')
    return { config, registered, mode: config.mode, render }
  }

  if (config.mode === 'shadow') {
    // Shadow: render and record, never inject. The waterfall listener returns
    // the assembly it received, so even a bug here cannot change the prompt —
    // and the whole body is wrapped so an exception can only cost a ledger row.
    ctx.effect(() => ctx.on(ASSEMBLE_EVENT, async (_assembly, context, next) => {
      const assembly = await next()
      try {
        record(renderWithAcquisition(context))
      } catch (error) {
        if (!loggedLedgerFailure) {
          loggedLedgerFailure = true
          log(`[dsh-memory-inject] shadow 渲染失败（仅提示一次，不影响会话）: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return assembly
    }), 'dsh-memory-inject: shadow render ledger')
    return { config, registered, mode: config.mode, render }
  }

  // Inject: the original seam, unchanged.
  let applied = false
  ctx.effect(() => {
    try {
      const dispose = ctx.systemPrompt.context({
        name: SNAPSHOT_CONTEXT_NAME,
        order: SNAPSHOT_ORDER,
        // Belt-and-braces against evolve issue #53: the body is already
        // `{{`-free (sanitizeSnapshotBody), and `interpolate: false` keeps the
        // host from parsing anything that ever slips through. Supported by
        // `@deepseek-ai/dsh-system-prompt` 0.2.2-rc.1 (`PromptContext.interpolate`).
        interpolate: false,
        text: (context) => {
          const rendered = renderWithAcquisition(context)
          record(rendered)
          return rendered.text
        },
      })
      applied = true
      return dispose
    } catch (error) {
      // Idempotence guard (evolve issue #23): the loader once assembled a plugin
      // twice, and a duplicate insert into the same prompt layer throws
      // "already registered". Skipping keeps the rest of the plugin alive; any
      // other error is a real defect and must surface.
      if (error instanceof Error && error.message.includes('already registered')) {
        log(`[dsh-memory-inject] ${SNAPSHOT_CONTEXT_NAME} 已注册，跳过重复注册（幂等保护）`)
        return () => {}
      }
      throw error
    }
  }, 'dsh-memory-inject: memory snapshot')

  if (applied) registered.push(SNAPSHOT_CONTEXT_NAME)
  return { config, registered, mode: config.mode, render }
}

/** Exported for tests/scripts that need the discipline text without a host. */
export { TEXT }
