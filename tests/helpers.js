/**
 * Shared test helpers (not a test file — `npm test` globs `tests/*.test.js`).
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Fresh temp directory (caller removes it in `t.after`). */
export function tempDir(prefix = 'dsh-memory-inject-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** Remove a temp directory, ignoring errors. */
export function dropDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

/** Absolute path of a fixture file. */
export function fixturePath(name) {
  return join(HERE, 'fixtures', name)
}

/** Parse a JSON fixture (fresh object per call — tests must not share state). */
export function fixture(name) {
  return JSON.parse(readFileSync(fixturePath(name), 'utf8'))
}

/**
 * Minimal cordis-like context for the prompt-context seam **and** the
 * `system-prompt/assemble` event (shadow mode uses only the latter).
 * Records every registration spec so tests can inspect name/order/interpolate,
 * counts `systemPrompt.context` calls (shadow must make zero), and runs every
 * `ctx.effect` so disposal is testable.
 */
export function fakeCtx({ failWith = null } = {}) {
  const contexts = []
  const effects = []
  const disposers = []
  const listeners = new Map()
  let contextCalls = 0
  return {
    systemPrompt: {
      context(spec) {
        contextCalls += 1
        if (failWith !== null) throw failWith
        assert.equal(typeof spec?.name, 'string', 'prompt context must carry a name')
        assert.equal(typeof spec?.order, 'number', 'prompt context must carry a numeric order')
        contexts.push(spec)
        return () => {
          const index = contexts.indexOf(spec)
          if (index >= 0) contexts.splice(index, 1)
        }
      },
    },
    on(event, listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    /** Test-only: fire every listener registered for `event`. */
    async emit(event, ...args) {
      const results = []
      for (const listener of listeners.get(event) ?? []) results.push(await listener(...args))
      return results
    },
    listenerCount(event) {
      return (listeners.get(event) ?? []).length
    },
    /** How many times `systemPrompt.context` was called (shadow mode: 0). */
    contextCallCount() {
      return contextCalls
    },
    effect(fn, label) {
      effects.push(label)
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    /** Test-only view of what got registered (in registration order). */
    registered() {
      return [...contexts]
    },
    effectLabels() {
      return [...effects]
    },
    /** Simulate plugin unload: run every disposer in reverse. */
    unload() {
      for (const dispose of [...disposers].reverse()) {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
}

/** `AssembleContext` as the host passes it (`@deepseek-ai/dsh-agent` augments it with the agent). */
export function assemblyFor({ sessionId = 'sess-test', cwd = '/Users/echerlos/syncfolder/project/dsfolder', origin = null } = {}) {
  const header = { cwd }
  if (origin !== null) header.origin = origin
  return { agent: { session: { id: sessionId, header } } }
}

/** A reader stub returning one fixed result. */
export function readerReturning(result) {
  const calls = []
  const reader = (cwd) => {
    calls.push(cwd)
    return result
  }
  reader.calls = calls
  return reader
}

/** Run `fn` with DSH_HOME pointed at `dir`, restoring the previous value. */
export function withDshHome(dir, fn) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
}

/** A logger that records lines instead of printing them. */
export function captureLog() {
  const lines = []
  const log = (line) => {
    lines.push(String(line))
  }
  log.lines = lines
  return log
}

/** A process-runner stub (the seam `createSnapshotReader` takes as `run`). */
export function runReturning(result = {}) {
  const calls = []
  const run = (argv, options) => {
    calls.push({ argv, options })
    return {
      status: 0,
      signal: null,
      stdout: '',
      stderr: '',
      errorCode: null,
      errorMessage: null,
      ...result,
    }
  }
  run.calls = calls
  return run
}
