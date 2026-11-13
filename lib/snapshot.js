/**
 * dsh-memory-inject — snapshot acquisition (the data-source face).
 *
 * The whole injection is only as good as this step, and this step is the one
 * that can fail for reasons the plugin does not control (los-memory not
 * installed yet, python missing, repo moved, service slow). Every failure here
 * is **fail-open by construction**: the caller gets `{ ok: false, reason }`
 * and renders the discipline half only, so a broken memory service never costs
 * a session its system prompt.
 *
 * Why synchronous: `ctx.systemPrompt.context({ text })` accepts a *sync*
 * callback (`(context: AssembleContext) => string`) — the host resolves prompt
 * context during assembly, not in an async hook. A snapshot therefore has to be
 * `spawnSync`. Cost is bounded by `timeoutMs` (default 3s, worst case only when
 * the service hangs) and a success-only TTL cache keeps a step's retries from
 * paying it twice (see {@link createSnapshotReader}).
 *
 * Data contract (frozen with the los-memory side, see task-6 / README):
 *   python3 -m memory_tool mem snapshot --json [--cwd <abs>] [--branch main]
 *           [--max-entries N] [--max-chars N]
 *   → { "ok": true, "schema": 1, "cwd": …, "branch": "main"|null,
 *       "project": "<sha1(cwd)[:12]>", "project_slug": "dsfolder"|null,
 *       "tracks": { memory|user|key: { mode: "summary"|"full", count,
 *                  entries: [{ id, summary, content_len }], branch_filtered? } },
 *       "daily": { date, count }, "project_log": { count },
 *       "slots": {…}, "degraded": ["branch_unresolved"] }
 *
 * @module dsh-memory-inject/snapshot
 */

import { spawnSync } from 'node:child_process'

/** The schema version this plugin understands. Anything else is fail-open. */
export const SNAPSHOT_SCHEMA = 1

/** stdout cap. Default spawnSync maxBuffer is 1 MiB, which SIGTERMs a big JSON. */
export const MAX_STDOUT_BYTES = 32 * 1024 * 1024

/** How long a successful snapshot is reused (one step's retries hit the cache). */
export const CACHE_TTL_MS = 2000

/**
 * Split a command line into argv without invoking a shell.
 *
 * `snapshotCommand` is a user-facing config string; running it through
 * `shell: true` would turn a typo (or a pasted path with `;`) into arbitrary
 * execution inside the host process. Supports single and double quotes so a
 * repo path with spaces still works. Unbalanced quotes throw — a malformed
 * command should be visible, not silently half-run.
 * @param {string} command - e.g. `python3 -m memory_tool mem snapshot --json`.
 * @returns {string[]} argv (never empty for a non-empty command).
 * @throws {Error} on an unterminated quote or an empty command.
 */
export function splitCommand(command) {
  const argv = []
  let current = ''
  let started = false
  let quote = null
  for (const char of String(command)) {
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n') {
      if (started) {
        argv.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (quote !== null) throw new Error(`dsh-memory-inject: snapshotCommand 引号未闭合：${command}`)
  if (started) argv.push(current)
  if (argv.length === 0) throw new Error('dsh-memory-inject: snapshotCommand 为空')
  return argv
}

/** Default `spawnSync`-based runner (injectable for tests). */
export function runCommandSync(argv, { cwd, timeoutMs }) {
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd,
    timeout: timeoutMs,
    maxBuffer: MAX_STDOUT_BYTES,
    encoding: 'utf8',
    killSignal: 'SIGKILL',
    // A snapshot must not inherit a terminal: no stdin, capture both streams.
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: result.status,
    signal: result.signal,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    errorCode: result.error === undefined || result.error === null ? null : result.error.code ?? 'ERR',
    errorMessage: result.error === undefined || result.error === null ? null : String(result.error.message ?? result.error),
  }
}

/** @returns {boolean} true when `value` is a plain object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate the parsed snapshot against the frozen contract.
 *
 * Only the fields this plugin actually renders are required — a track without
 * `entries` is treated as empty (not as an error), because "no memories yet" is
 * a legitimate state. `ok:false`, a foreign `schema`, and a non-object are
 * rejected: rendering a shape we do not understand is how a silent contract
 * drift turns into wrong context.
 * @param {unknown} payload - parsed JSON.
 * @returns {{ok: true, snapshot: object} | {ok: false, reason: string, detail?: string}}
 */
export function validateSnapshot(payload) {
  if (!isObject(payload)) return { ok: false, reason: 'shape', detail: '顶层不是对象' }
  if (payload.ok !== true) {
    const detail = payload.error === undefined ? undefined : JSON.stringify(payload.error).slice(0, 200)
    return { ok: false, reason: 'not_ok', detail }
  }
  if (payload.schema !== SNAPSHOT_SCHEMA) {
    return { ok: false, reason: 'schema_mismatch', detail: `schema=${JSON.stringify(payload.schema)}` }
  }
  if (payload.tracks !== undefined && !isObject(payload.tracks)) {
    return { ok: false, reason: 'shape', detail: 'tracks 不是对象' }
  }
  const tracks = isObject(payload.tracks) ? payload.tracks : {}
  for (const [name, track] of Object.entries(tracks)) {
    if (track === null || track === undefined) continue
    if (!isObject(track)) return { ok: false, reason: 'shape', detail: `tracks.${name} 不是对象` }
    if (track.entries !== undefined && !Array.isArray(track.entries)) {
      return { ok: false, reason: 'shape', detail: `tracks.${name}.entries 不是数组` }
    }
  }
  return { ok: true, snapshot: payload }
}

/**
 * Build the reader used by the prompt-context callback.
 *
 * @param {object} options
 * @param {object} options.config - resolved plugin config.
 * @param {(line: string) => void} [options.log] - failure logger (one line per distinct failure).
 * @param {typeof runCommandSync} [options.run] - process runner (tests inject a fake).
 * @param {() => number} [options.now] - clock (tests drive the cache TTL).
 * @param {number} [options.cacheTtlMs] - success-cache TTL (tests shorten it).
 * @returns {(cwd: string|undefined) => {ok: boolean, snapshot?: object, reason?: string, detail?: string, cached?: boolean}}
 */
export function createSnapshotReader({ config, log = () => {}, run = runCommandSync, now = Date.now, cacheTtlMs = CACHE_TTL_MS }) {
  /** @type {{key: string, at: number, result: object} | null} */
  let cache = null
  /** @type {Set<string>} — each distinct failure reason is logged once per process. */
  const logged = new Set()

  const fail = (reason, detail) => {
    const signature = `${reason}|${detail ?? ''}`
    if (!logged.has(signature)) {
      logged.add(signature)
      log(`[dsh-memory-inject] snapshot 失败（${reason}${detail === undefined ? '' : `: ${detail}`}）：本轮不注入记忆段，仅保留收尾纪律`)
    }
    return { ok: false, reason, ...(detail === undefined ? {} : { detail }) }
  }

  return function readSnapshot(cwd) {
    const key = `${cwd ?? ''}|${config.maxEntries}|${config.maxChars}`
    const at = now()
    if (cache !== null && cache.key === key && at - cache.at <= cacheTtlMs) {
      return { ...cache.result, cached: true }
    }
    let argv
    try {
      argv = splitCommand(config.snapshotCommand)
    } catch (error) {
      return fail('command_invalid', error instanceof Error ? error.message : String(error))
    }
    // The command must accept the contract's flags (`--json`, `--cwd`,
    // `--max-entries`, `--max-chars`); the default command already carries
    // `--json`, so only add it when the configured string omits it.
    const args = argv.includes('--json') ? [...argv] : [...argv, '--json']
    // `--cwd` is the session's project dir (key-track scoping); branch is left
    // to los-memory — it owns the resolution and reports `branch_unresolved`
    // through `degraded` when it cannot. Passing our own guess would create a
    // second source of truth for the same fact.
    if (typeof cwd === 'string' && cwd.length > 0) args.push('--cwd', cwd)
    args.push('--max-entries', String(config.maxEntries), '--max-chars', String(config.maxChars))

    let result
    try {
      result = run(args, { cwd: config.losMemoryRepo, timeoutMs: config.timeoutMs })
    } catch (error) {
      return fail('spawn_failed', error instanceof Error ? error.message : String(error))
    }
    if (result.errorCode === 'ETIMEDOUT') return fail('timeout', `${config.timeoutMs}ms（${config.losMemoryRepo}）`)
    if (result.errorCode === 'ENOENT') return fail('spawn_failed', `命令不存在：${argv[0]}`)
    if (result.errorCode === 'ENOBUFS') return fail('stdout_overflow', `>${MAX_STDOUT_BYTES} 字节`)
    if (result.errorCode !== null && result.errorCode !== undefined) {
      return fail('spawn_failed', `${result.errorCode}: ${result.errorMessage ?? ''}`.trim())
    }
    if (result.status !== 0) {
      // stderr is often empty (the CLI reports failures as JSON on stdout), so
      // do not render a dangling ": " after the exit code.
      const stderrText = (result.stderr ?? '').trim().slice(0, 200)
      return fail(`exit:${result.status}`, stderrText.length > 0 ? stderrText : undefined)
    }
    let payload
    try {
      payload = JSON.parse(result.stdout)
    } catch {
      return fail('json', (result.stdout ?? '').slice(0, 120).replace(/\s+/g, ' '))
    }
    const verdict = validateSnapshot(payload)
    if (verdict.ok !== true) return fail(verdict.reason, verdict.detail)
    const ok = { ok: true, snapshot: verdict.snapshot }
    cache = { key, at, result: ok }
    return ok
  }
}
