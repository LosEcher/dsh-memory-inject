/**
 * Plugin wiring: the two modes (`shadow` / `inject`), the seams they use, the
 * render ledger, and the fail-closed config boundary.
 *
 * The negative controls are the point:
 *   - `shadow` must make **zero** `systemPrompt.context` calls (a shadow run that
 *     injects is worse than no shadow run at all — you cannot tell the two
 *     prompts apart afterwards);
 *   - a ledger failure must not change the text or throw;
 *   - an assembly error in shadow must return the assembly it was given;
 *   - a non-"already registered" registration error must propagate.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, ASSEMBLE_EVENT, inject, name, SNAPSHOT_CONTEXT_NAME, SNAPSHOT_ORDER } from '../lib/index.js'
import { resolveConfig } from '../lib/config.js'
import { buildRenderEvent, createRenderLedger, monthKey, renderLedgerPath } from '../lib/ledger.js'
import { TEXT } from '../lib/text.js'
import { assemblyFor, captureLog, dropDir, fakeCtx, fixture, readerReturning, tempDir, withDshHome } from './helpers.js'

/** A ledger stub that records the **normalized row** (same shape the file gets). */
function memoryLedger() {
  const rows = []
  return {
    dir: '/virtual/memory-inject',
    append(meta) {
      rows.push(buildRenderEvent(meta))
      return { ok: true, path: '/virtual/memory-inject/renders-test.jsonl' }
    },
    rows,
  }
}

const NORMAL = fixture('snapshot-normal.json')
const okReader = () => readerReturning({ ok: true, snapshot: NORMAL })

test('插件身份：name / inject 面 / 段名与顺序（段名沿用 evolve，不改）', () => {
  assert.equal(name, 'dsh-memory-inject')
  assert.deepEqual(inject, ['systemPrompt'])
  assert.equal(SNAPSHOT_CONTEXT_NAME, 'memory:snapshot')
  assert.equal(SNAPSHOT_ORDER, 500)
  assert.equal(ASSEMBLE_EVENT, 'system-prompt/assemble')
})

test('默认 mode=shadow：注册零个 prompt context，只挂 assemble 监听器', () => {
  const ctx = fakeCtx()
  const log = captureLog()
  const plugin = apply(ctx, {}, { reader: okReader(), log, ledger: memoryLedger() })
  assert.equal(plugin.mode, 'shadow')
  assert.deepEqual(plugin.registered, [])
  assert.equal(ctx.registered().length, 0)
  assert.equal(ctx.contextCallCount(), 0, 'shadow 模式不得调用 ctx.systemPrompt.context')
  assert.equal(ctx.listenerCount(ASSEMBLE_EVENT), 1)
  assert.deepEqual(ctx.effectLabels(), ['dsh-memory-inject: shadow render ledger'])
  assert.deepEqual(log.lines, [])
})

test('shadow：assemble 事件 → 原样返回 assembly + 写一行台账（不注入）', async () => {
  const ctx = fakeCtx()
  const ledger = memoryLedger()
  apply(ctx, {}, { reader: okReader(), log: captureLog(), ledger })
  const assembly = { sections: [], contexts: [], variables: {}, tools: [] }
  const [returned] = await ctx.emit(ASSEMBLE_EVENT, assembly, assemblyFor({ sessionId: 'sess-shadow' }), async () => assembly)
  assert.equal(returned, assembly, 'shadow 必须原样返回（不得改装配结果）')
  assert.equal(ledger.rows.length, 1)
  const row = ledger.rows[0]
  assert.equal(row.sessionId, 'sess-shadow')
  assert.equal(row.mode, 'shadow')
  assert.equal(row.ok, true)
  assert.equal(row.error, null)
  assert.deepEqual(row.entries, { memory: 3, user: 2, key: 3 })
  // 2026-12-05: the row must name the budget that shaped it (observe's bands
  // are keyed by maxEntries); defaults are 400 / 90000.
  assert.deepEqual(row.budget, { maxEntries: 400, maxChars: 90_000 })
  assert.equal(row.cwd, '/Users/echerlos/syncfolder/project/dsfolder')
  assert.equal(row.branch, 'main')
  assert.match(row.renderHash, /^[0-9a-f]{12}$/)
  assert.deepEqual(row.tracks, { daily: false, project: false, key: true })
  assert.equal(row.chars.total > 0, true)
  assert.equal(row.chars.key > 0, true)
})

test('shadow：台账抛错也不能影响会话（assembly 照旧返回，日志只提示一次）', async () => {
  const ctx = fakeCtx()
  const log = captureLog()
  apply(ctx, {}, {
    reader: okReader(),
    log,
    ledger: { dir: '/virtual', append() { throw new Error('disk full') } },
  })
  const assembly = { sections: [], contexts: [], variables: {}, tools: [] }
  const captured = []
  for (const _ of [0, 1]) {
    const [returned] = await ctx.emit(ASSEMBLE_EVENT, assembly, assemblyFor({ sessionId: 'sess-boom' }), async () => {
      captured.push(1)
      return assembly
    })
    assert.equal(returned, assembly)
  }
  assert.equal(captured.length, 2, 'next() 必须每次都被调用（不能让下游装配被吞）')
  assert.equal(log.lines.length, 1, '同一失败只提示一次')
  assert.match(log.lines[0], /shadow 渲染失败/)
})

test('shadow：采集失败也落一行台账（ok=false + error=原因），但会话照旧', async () => {
  const ctx = fakeCtx()
  const ledger = memoryLedger()
  apply(ctx, {}, { reader: readerReturning({ ok: false, reason: 'timeout' }), log: captureLog(), ledger })
  const assembly = { sections: [], contexts: [], variables: {}, tools: [] }
  await ctx.emit(ASSEMBLE_EVENT, assembly, assemblyFor({ sessionId: 'sess-fail' }), async () => assembly)
  const row = ledger.rows[0]
  assert.equal(row.ok, false)
  assert.equal(row.error, 'timeout')
  assert.deepEqual(row.entries, { memory: 0, user: 0, key: 0 }, '失败不得渲染成"库是空的"')
  assert.equal(row.keyMode, null, '什么都没渲染时不得声称 mode=summary')
  assert.equal(row.chars.total > 0, true, '纪律段仍在（fail-open 的另一半）')
})

test('mode=inject：注册 memory:snapshot（order=500、interpolate=false、ctx.effect），并写台账', () => {
  const ctx = fakeCtx()
  const ledger = memoryLedger()
  const plugin = apply(ctx, { mode: 'inject' }, { reader: okReader(), log: captureLog(), ledger })
  assert.deepEqual(plugin.registered, [SNAPSHOT_CONTEXT_NAME])
  assert.equal(ctx.contextCallCount(), 1)
  assert.equal(ctx.listenerCount(ASSEMBLE_EVENT), 0, 'inject 模式不挂 shadow 监听器')
  const spec = ctx.registered()[0]
  assert.equal(spec.name, 'memory:snapshot')
  assert.equal(spec.order, 500)
  assert.equal(spec.interpolate, false, 'interpolate:false 是 {{ 的第二道防线')

  const text = spec.text(assemblyFor({ sessionId: 'sess-inject' }))
  assert.ok(text.includes('## 长期记忆（摘要模式'))
  assert.equal(ledger.rows.length, 1)
  assert.equal(ledger.rows[0].mode, 'inject')
  assert.equal(ledger.rows[0].sessionId, 'sess-inject')
  assert.match(ledger.rows[0].renderHash, /^[0-9a-f]{12}$/)
})

test('卸载即注销（两种模式各自 disposal）', () => {
  const injectCtx = fakeCtx()
  apply(injectCtx, { mode: 'inject' }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() })
  assert.equal(injectCtx.registered().length, 1)
  injectCtx.unload()
  assert.equal(injectCtx.registered().length, 0)

  const shadowCtx = fakeCtx()
  apply(shadowCtx, {}, { reader: okReader(), log: captureLog(), ledger: memoryLedger() })
  assert.equal(shadowCtx.listenerCount(ASSEMBLE_EVENT), 1)
  shadowCtx.unload()
  assert.equal(shadowCtx.listenerCount(ASSEMBLE_EVENT), 0)
})

test('端到端 fail-open（inject）：只有纪律段 + reader 记一行原因', () => {
  const ctx = fakeCtx()
  const log = captureLog()
  apply(ctx, { mode: 'inject' }, { reader: readerReturning({ ok: false, reason: 'exit:2' }), log, ledger: memoryLedger() })
  const text = ctx.registered()[0].text(assemblyFor({ sessionId: 'sess-fail' }))
  assert.equal(text.includes('## 长期记忆'), false)
  assert.equal(text.includes('## 本项目关键记忆'), false)
  assert.ok(text.includes(TEXT.readHint))
  assert.ok(text.includes(TEXT.turnEnd))
  assert.deepEqual(log.lines, [], '原因由 reader 记；index 只补 cwd 缺失与台账失败')
})

test('装配上下文没有 agent/cwd ⇒ 跳过 key 轨并只记一次降级日志', () => {
  const ctx = fakeCtx()
  const log = captureLog()
  const plugin = apply(ctx, { mode: 'inject' }, { reader: okReader(), log, ledger: memoryLedger() })
  const first = plugin.render({})
  const second = plugin.render({})
  assert.ok(first.meta.degraded.includes('cwd_unresolved'))
  assert.equal(first.text.includes('## 本项目关键记忆'), false)
  assert.equal(second.text.includes('## 本项目关键记忆'), false)
  assert.equal(log.lines.length, 1, '降级日志只记一次')
  assert.match(log.lines[0], /cwd_unresolved/)
})

test('enabled=false ⇒ 完全不注册、不挂监听、不写台账、render 返回空', async () => {
  const ctx = fakeCtx()
  const ledger = memoryLedger()
  const log = captureLog()
  const plugin = apply(ctx, { enabled: false, mode: 'inject' }, { reader: okReader(), log, ledger })
  assert.deepEqual(plugin.registered, [])
  assert.equal(ctx.contextCallCount(), 0)
  assert.equal(ctx.listenerCount(ASSEMBLE_EVENT), 0)
  assert.deepEqual(ctx.effectLabels(), [], '关闭时连 effect 都不建')
  assert.equal(plugin.render(assemblyFor({})).text, '')
  assert.equal(ledger.rows.length, 0)
  assert.match(log.lines[0], /enabled=false/)
})

test('幂等保护：already registered ⇒ 跳过并告警；其它注册错误必须照抛', () => {
  const dup = fakeCtx({ failWith: new Error('prompt context "memory:snapshot" already registered') })
  const log = captureLog()
  const plugin = apply(dup, { mode: 'inject' }, { reader: okReader(), log, ledger: memoryLedger() })
  assert.deepEqual(plugin.registered, [])
  assert.match(log.lines[0], /已注册，跳过重复注册/)

  const broken = fakeCtx({ failWith: new Error('prompt context "memory:snapshot" order must be a finite number') })
  assert.throws(
    () => apply(broken, { mode: 'inject' }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() }),
    /order must be a finite number/,
  )
})

test('配置边界 fail-closed：未知键与非法 mode 都在 apply 就抛', () => {
  const ctx = fakeCtx()
  assert.throws(
    () => apply(ctx, { injectMemory: true }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() }),
    /未知配置项 "injectMemory"/,
  )
  assert.throws(
    () => apply(ctx, { mode: 'dry-run' }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() }),
    /mode 必须是 "shadow" 或 "inject" 之一（收到 "dry-run"）/,
  )
  assert.throws(
    () => apply(ctx, { mode: true }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() }),
    /mode 必须是 "shadow" 或 "inject" 之一/,
  )
  assert.equal(ctx.registered().length, 0)
  assert.equal(ctx.contextCallCount(), 0)
})

test('本插件不注册任何 agent 工具（P2 边界）', () => {
  const ctx = fakeCtx() // no `tools` service at all — a plugin that needed it would throw
  assert.equal('tools' in ctx, false)
  const plugin = apply(ctx, { mode: 'inject' }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() })
  assert.deepEqual(plugin.registered, [SNAPSHOT_CONTEXT_NAME])
  assert.deepEqual(inject, ['systemPrompt'])
})

test('真实台账落地：DSH_HOME 隔离下写出 renders-YYYY-MM.jsonl，字段齐全', async () => {
  const dir = tempDir()
  try {
    const ctx = fakeCtx()
    const run = () => withDshHome(dir, () => {
      apply(ctx, {}, { reader: okReader(), log: captureLog() })
      const assembly = { sections: [], contexts: [], variables: {}, tools: [] }
      return ctx.emit(ASSEMBLE_EVENT, assembly, assemblyFor({ sessionId: 'sess-real-ledger' }), async () => assembly)
    })
    const now = Date.now()
    await run()
    {
      const path = renderLedgerPath(join(dir, 'memory-inject'), now)
      const lines = readFileSync(path, 'utf8').trim().split('\n')
      assert.equal(lines.length, 1)
      const row = JSON.parse(lines[0])
      for (const key of ['ts', 'op', 'schema', 'source', 'sessionId', 'cwd', 'branch', 'subagent', 'entries', 'chars',
        'keyMode', 'memoryMode', 'userMode', 'renderHash', 'callsSinceLast', 'sampled', 'tracks', 'degraded', 'truncated', 'mode', 'ok', 'error']) {
        assert.ok(key in row, `台账缺字段 ${key}`)
      }
      assert.equal(row.op, 'snapshot.render')
      assert.equal(row.schema, 1)
      assert.equal(row.source, 'dsh-memory-inject')
      assert.equal(row.mode, 'shadow')
      assert.match(row.renderHash, /^[0-9a-f]{12}$/)
      assert.equal(row.callsSinceLast, 1)
      assert.equal(row.sampled, false)
      assert.deepEqual(Object.keys(row.chars).sort(), ['key', 'memory', 'total', 'user'])
      assert.deepEqual(Object.keys(row.entries).sort(), ['key', 'memory', 'user'])
      assert.equal(path.includes(monthKey(now)), true, '文件名必须按月分文件')
    }
  } finally {
    dropDir(dir)
  }
})

test('台账采样：同文重复渲染折叠成一行，callsSinceLast 记回被折叠的调用数', () => {
  const dir = tempDir()
  try {
    const lines = []
    const ledger = createRenderLedger({
      dir: join(dir, 'memory-inject'),
      append: (_path, line) => lines.push(line),
      ensureDir: () => {},
    })
    const base = { sessionId: 's', entries: { memory: 1, user: 0, key: 0 }, chars: { total: 10 }, renderHash: 'aaaaaaaaaaaa' }
    assert.equal(ledger.append(base).ok, true)
    assert.equal(ledger.append(base).skipped, true)
    assert.equal(ledger.append(base).skipped, true)
    assert.equal(lines.length, 1, '内容未变不逐次落行')
    const changed = ledger.append({ ...base, renderHash: 'bbbbbbbbbbbb' })
    assert.equal(changed.ok, true)
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[1]).callsSinceLast, 3, '第二条要记回折叠掉的 3 次调用')
    assert.equal(JSON.parse(lines[0]).sampled, false)
  } finally {
    dropDir(dir)
  }
})

test('台账写入失败不抛：assembly 照旧返回，只提示一次（telemetry never breaks the session）', async () => {
  const dir = tempDir()
  try {
    // A *file* where the ledger directory should be: mkdir fails for any uid
    // (unlike a chmod-based injection, which root silently ignores).
    writeFileSync(join(dir, 'memory-inject'), 'this is a file, not a directory')
    const log = captureLog()
    const ctx = fakeCtx()
    withDshHome(dir, () => { apply(ctx, {}, { reader: okReader(), log }) })
    const assembly = { sections: [], contexts: [], variables: [], tools: [] }
    for (const _ of [0, 1]) {
      const [returned] = await ctx.emit(ASSEMBLE_EVENT, assembly, assemblyFor({}), async () => assembly)
      assert.equal(returned, assembly)
    }
    assert.equal(log.lines.filter((line) => line.includes('台账写入失败')).length, 1, '同一失败只提示一次')
  } finally {
    dropDir(dir)
  }
})

test('config 透出：返回的 config 是 resolved 形态（含 mode）', () => {
  const ctx = fakeCtx()
  const plugin = apply(ctx, { mode: 'inject', maxChars: 1234 }, { reader: okReader(), log: captureLog(), ledger: memoryLedger() })
  assert.equal(plugin.config.maxChars, 1234)
  assert.equal(plugin.config.mode, 'inject')
  assert.equal(plugin.config.timeoutMs, resolveConfig({}).timeoutMs)
})
