/**
 * Acquisition layer: argv building, contract validation, and every failure
 * mode going fail-open with one log line.
 *
 * The negative controls are the point:
 *   - a failure MUST NOT return a snapshot (an "empty" snapshot would render
 *     memory sections that claim the store is empty);
 *   - the real `spawnSync` path is exercised with a local fake command, so
 *     timeout/rc/json handling is not just a mocked return value.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  CACHE_TTL_MS, SNAPSHOT_SCHEMA, createSnapshotReader, runCommandSync, splitCommand, validateSnapshot,
} from '../lib/snapshot.js'
import { resolveConfig } from '../lib/config.js'
import { captureLog, dropDir, fixture, fixturePath, runReturning, tempDir } from './helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE = join(HERE, 'fixtures', 'fake-snapshot.mjs')

/** Build a reader over a fake runner + captured log. */
function readerWith(result, options = {}) {
  const log = captureLog()
  const run = runReturning(result)
  const config = resolveConfig({ losMemoryRepo: '/tmp/los-memory-fixture', ...options.config })
  const reader = createSnapshotReader({ config, log, run, ...options.reader })
  return { reader, run, log, config }
}

test('splitCommand：空格分词、引号保留路径空格、未闭合引号抛错', () => {
  assert.deepEqual(splitCommand('python3 -m memory_tool mem snapshot --json'),
    ['python3', '-m', 'memory_tool', 'mem', 'snapshot', '--json'])
  assert.deepEqual(splitCommand('python3 "/a repo/b.py" --x'), ['python3', '/a repo/b.py', '--x'])
  assert.deepEqual(splitCommand("node 'x y.mjs'"), ['node', 'x y.mjs'])
  assert.throws(() => splitCommand('node "unterminated'), /引号未闭合/)
  assert.throws(() => splitCommand('   '), /snapshotCommand 为空/)
})

test('validateSnapshot：ok/schema 形状校验，ok:false 与 schema 漂移都必须拒（不得当空快照渲染）', () => {
  assert.equal(validateSnapshot(fixture('snapshot-normal.json')).ok, true)
  assert.equal(validateSnapshot({ ok: true, schema: SNAPSHOT_SCHEMA }).ok, true)

  const notOk = validateSnapshot(fixture('snapshot-notok.json'))
  assert.equal(notOk.ok, false)
  assert.equal(notOk.reason, 'not_ok')

  const wrongSchema = validateSnapshot({ ok: true, schema: 2, tracks: {} })
  assert.equal(wrongSchema.ok, false)
  assert.equal(wrongSchema.reason, 'schema_mismatch')

  assert.equal(validateSnapshot([]).reason, 'shape')
  assert.equal(validateSnapshot({ ok: true, schema: 1, tracks: [] }).reason, 'shape')
  assert.equal(validateSnapshot({ ok: true, schema: 1, tracks: { memory: { entries: 'x' } } }).reason, 'shape')
})

test('argv 契约：追加 --cwd/--max-entries/--max-chars，且不重复 --json', () => {
  const { reader, run } = readerWith({ stdout: JSON.stringify(fixture('snapshot-normal.json')) })
  const result = reader('/Users/echerlos/syncfolder/project/dsfolder')
  assert.equal(result.ok, true)
  assert.equal(run.calls.length, 1)
  assert.deepEqual(run.calls[0].argv, [
    'python3', '-m', 'memory_tool', 'mem', 'snapshot', '--json',
    '--cwd', '/Users/echerlos/syncfolder/project/dsfolder',
    '--max-entries', '400', '--max-chars', '90000',
  ])
  assert.equal(run.calls[0].options.cwd, '/tmp/los-memory-fixture')
  assert.equal(run.calls[0].options.timeoutMs, 3000)
})

test('无 cwd 时不追加 --cwd（不猜 process.cwd()）', () => {
  const { reader, run } = readerWith({ stdout: JSON.stringify(fixture('snapshot-empty.json')) })
  reader(undefined)
  assert.equal(run.calls[0].argv.includes('--cwd'), false)
})

test('超时 ⇒ fail-open reason=timeout + 一行日志（带毫秒与 repo）', () => {
  const { reader, log } = readerWith({ errorCode: 'ETIMEDOUT', status: null })
  const result = reader('/p')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.equal(log.lines.length, 1)
  assert.match(log.lines[0], /snapshot 失败（timeout: 3000ms/)
  assert.match(log.lines[0], /仅保留收尾纪律/)
})

test('退出码非 0 ⇒ fail-open reason=exit:<code>，且带上 stderr 摘要', () => {
  const { reader, log } = readerWith({ status: 2, stderr: 'ledger unavailable' })
  const result = reader('/p')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'exit:2')
  assert.match(log.lines[0], /exit:2/)
  assert.match(log.lines[0], /ledger unavailable/)
})

test('坏 JSON ⇒ fail-open reason=json；ok:false ⇒ not_ok；schema=2 ⇒ schema_mismatch', () => {
  const bad = readerWith({ stdout: '{not json' })
  assert.equal(bad.reader('/p').reason, 'json')

  const notOk = readerWith({ stdout: JSON.stringify(fixture('snapshot-notok.json')) })
  assert.equal(notOk.reader('/p').reason, 'not_ok')

  const schema2 = readerWith({ stdout: JSON.stringify({ ok: true, schema: 2, tracks: {} }) })
  assert.equal(schema2.reader('/p').reason, 'schema_mismatch')
})

test('命令不存在 ⇒ spawn_failed（点名命令），runner 抛错也 fail-open', () => {
  const missing = readerWith({ errorCode: 'ENOENT', status: null })
  const result = missing.reader('/p')
  assert.equal(result.reason, 'spawn_failed')
  assert.match(missing.log.lines[0], /python3/)

  const log = captureLog()
  const reader = createSnapshotReader({
    config: resolveConfig({}),
    log,
    run: () => {
      throw new Error('boom')
    },
  })
  assert.equal(reader('/p').reason, 'spawn_failed')
  assert.match(log.lines[0], /boom/)
})

test('snapshotCommand 引号未闭合 ⇒ command_invalid（配置错误可见，不静默半跑）', () => {
  const log = captureLog()
  const reader = createSnapshotReader({ config: resolveConfig({ snapshotCommand: 'node "x' }), log, run: runReturning({}) })
  assert.equal(reader('/p').reason, 'command_invalid')
})

test('负向控制：同一失败只记一行，不同原因各记一行（日志不刷屏但也不吞不同原因）', () => {
  const log = captureLog()
  const config = resolveConfig({})
  let mode = 'timeout'
  const reader = createSnapshotReader({
    config,
    log,
    run: () => (mode === 'timeout'
      ? { status: null, errorCode: 'ETIMEDOUT', stdout: '', stderr: '', signal: 'SIGKILL', errorMessage: null }
      : { status: 3, errorCode: null, stdout: '', stderr: 'x', signal: null, errorMessage: null }),
  })
  reader('/p')
  reader('/p')
  assert.equal(log.lines.length, 1, '同一原因重复失败只记一次')
  mode = 'exit'
  reader('/p')
  assert.equal(log.lines.length, 2, '另一个原因必须单独记一行')
})

test('成功结果进 TTL 缓存（同 cwd 二次读不重启进程），过期后必须重跑', () => {
  let clock = 1000
  const log = captureLog()
  const run = runReturning({ stdout: JSON.stringify(fixture('snapshot-normal.json')) })
  const reader = createSnapshotReader({ config: resolveConfig({}), log, run, now: () => clock, cacheTtlMs: CACHE_TTL_MS })
  assert.equal(reader('/p').ok, true)
  assert.equal(reader('/p').cached, true)
  assert.equal(run.calls.length, 1)
  clock += CACHE_TTL_MS + 1
  reader('/p')
  assert.equal(run.calls.length, 2, '过期必须重跑（缓存不得变成永久快照）')
})

test('失败不进缓存：服务恢复后同一步即刻恢复注入（fail-open 必须可逆）', () => {
  let clock = 1000
  const log = captureLog()
  let broken = true
  const run = () => (broken
    ? { status: null, errorCode: 'ETIMEDOUT', stdout: '', stderr: '', signal: 'SIGKILL', errorMessage: null }
    : { status: 0, errorCode: null, stdout: JSON.stringify(fixture('snapshot-normal.json')), stderr: '', signal: null, errorMessage: null })
  const reader = createSnapshotReader({ config: resolveConfig({}), log, run, now: () => clock })
  assert.equal(reader('/p').ok, false)
  broken = false
  assert.equal(reader('/p').ok, true, '失败不得被缓存')
})

test('真实子进程路径（本地假命令，无网络/无 python）：正常 fixture 可解析', () => {
  const log = captureLog()
  const config = resolveConfig({
    snapshotCommand: `node ${FAKE} --mode normal --fixture snapshot-normal.json`,
    losMemoryRepo: HERE,
  })
  const reader = createSnapshotReader({ config, log })
  const result = reader('/Users/echerlos/syncfolder/project/dsfolder')
  assert.equal(result.ok, true, `expected ok, got ${JSON.stringify(result)}`)
  assert.equal(result.snapshot.tracks.memory.count, 3)
  assert.equal(result.snapshot.branch, 'main')
  assert.deepEqual(log.lines, [])
})

test('真实子进程路径：rc=2 / 坏 JSON / ok:false / 超时 各自 fail-open（可控夹具，不靠网络）', () => {
  const cases = [
    { command: `node ${FAKE} --mode rc2`, reason: 'exit:2' },
    { command: `node ${FAKE} --mode badjson`, reason: 'json' },
    { command: `node ${FAKE} --mode notok --fixture snapshot-notok.json`, reason: 'not_ok' },
  ]
  for (const item of cases) {
    const log = captureLog()
    const reader = createSnapshotReader({ config: resolveConfig({ snapshotCommand: item.command, losMemoryRepo: HERE }), log })
    const result = reader('/p')
    assert.equal(result.ok, false, item.command)
    assert.equal(result.reason, item.reason, item.command)
    assert.equal(log.lines.length, 1, `${item.command} 必须记一行`)
  }

  const log = captureLog()
  const start = Date.now()
  const reader = createSnapshotReader({
    config: resolveConfig({ snapshotCommand: `node ${FAKE} --mode timeout`, losMemoryRepo: HERE, timeoutMs: 400 }),
    log,
  })
  const result = reader('/p')
  const elapsed = Date.now() - start
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'timeout')
  assert.ok(elapsed < 5000, `超时必须在 timeoutMs 附近返回（实测 ${elapsed}ms）`)
})

test('真实子进程路径：spawnSync 的 stdout 上限不是默认 1MiB（大 JSON 不被 SIGTERM）', (t) => {
  // Payload goes through a temp file, not argv: a 1.5 MB command line hits
  // ARG_MAX (E2BIG) on macOS and would test the wrong failure.
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const payloadPath = join(dir, 'big-snapshot.json')
  const big = { ok: true, schema: 1, tracks: { memory: { mode: 'summary', count: 1, entries: [{ id: 'x1', summary: 'y'.repeat(1_500_000), content_len: 1_500_000 }] } } }
  writeFileSync(payloadPath, JSON.stringify(big))
  const script = 'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8"))'
  const result = runCommandSync(['node', '-e', script, payloadPath], { cwd: HERE, timeoutMs: 5000 })
  assert.equal(result.errorCode, null, `spawn 出错：${result.errorCode} ${result.errorMessage}`)
  assert.equal(result.status, 0)
  assert.ok(result.stdout.length > 1_000_000, '超过 1MiB 的 stdout 必须完整读回')
  assert.equal(JSON.parse(result.stdout).tracks.memory.entries[0].id, 'x1')
})

test('fixture 与契约一致：normal/empty/degraded/full/hostile 都能通过 validateSnapshot', () => {
  for (const name of ['snapshot-normal.json', 'snapshot-empty.json', 'snapshot-degraded.json', 'snapshot-full.json', 'snapshot-hostile.json']) {
    const verdict = validateSnapshot(fixture(name))
    assert.equal(verdict.ok, true, `${name} 未通过校验：${JSON.stringify(verdict)}`)
  }
  assert.ok(fixturePath('snapshot-normal.json').endsWith('snapshot-normal.json'))
})
