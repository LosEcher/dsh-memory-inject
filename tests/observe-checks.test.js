/**
 * 观测判据的三态语义 —— `judgeFreshness` / `judgeFlipChecks` / `probeRenderPath`。
 *
 * 这三条都是"把判据从**假红/假绿**里救出来"的改动，所以每条都必须有负向控制：
 *   · freshness：夜间 16.3h 无渲染**不得**判 fail（观测窗 D+1 实测的假红）；
 *                连续静默超硬上限**必须**判 fail（防止"永远 na"变成新的假绿）；
 *   · flipChecks：锚点未确立时**不得**拿空窗口冒充 pass；
 *                翻转后的 ok:false / 整条截断**必须**判 fail；
 *   · probe：工具缺失 ⇒ na（判不了），契约/渲染坏 ⇒ fail（真问题）。
 *
 * errors 拆 hard / transient（2026-11-18 用户拍板）后新增的钉法：
 *   · 单发 timeout 且 >6h 未复发 ⇒ **na**（D+4 那次 11 条红的回归用例）；
 *   · 单发 timeout 但发生在 ≤6h 内 ⇒ fail（可能仍在持续）；
 *   · 窗口内 ≥2 条 timeout ⇒ fail（不是单发事故）；
 *   · 任何非 timeout 的 ok:false（exit/契约/渲染抛错/无 error）⇒ errors-hard **必须** fail。
 *
 * 另有端到端夹具（真跑 `observe.mjs` 子进程，DSH_HOME 指向临时目录）：
 *   · 16.3h 空窗 ⇒ rc=0 且 freshness=na（旧实现这里 rc=1，每晚两条假 red）；
 *   · 空窗 + 一条翻转后 ok:false ⇒ rc=1（真红没有被一起治死）。
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_PRIMARY_CWD, judgeFlipChecks, judgeFreshness, probeRenderPath } from '../scripts/observe.mjs'
import { dropDir, tempDir } from './helpers.js'

// ── judgeFreshness ─────────────────────────────────────────────────────────

test('freshness 正控：刚渲染过 ⇒ pass', () => {
  const result = judgeFreshness({ ageH: 0.2, freshHours: 12, hardHours: 72 })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /0\.2 h/)
})

test('freshness 边界：恰好等于阈值 ⇒ pass（≤ 语义，不是 <）', () => {
  assert.equal(judgeFreshness({ ageH: 12, freshHours: 12, hardHours: 72 }).verdict, 'pass')
})

test('freshness 观测窗 D+1 实测：16.3h 空窗 ⇒ na，不是 fail（假红回归）', () => {
  const result = judgeFreshness({
    ageH: (16 * 3600 + 18 * 60) / 3600,
    freshHours: 12,
    hardHours: 72,
    newestTs: '2026-11-14T08:42:00.983Z',
  })
  assert.equal(result.verdict, 'na', result.detail)
  assert.match(result.detail, /无法区分/)
  assert.match(result.detail, /18|16\.3/)
})

test('freshness 负向控制：连续静默超硬上限 ⇒ fail（防止"永远 na"）', () => {
  const result = judgeFreshness({ ageH: 73, freshHours: 12, hardHours: 72 })
  assert.equal(result.verdict, 'fail', result.detail)
  assert.match(result.detail, /硬上限 72 h/)
})

test('freshness：时间戳不可用 ⇒ na，不抛异常', () => {
  assert.equal(judgeFreshness({}).verdict, 'na')
  assert.equal(judgeFreshness({ ageH: Number.NaN }).verdict, 'na')
})

// ── judgeFlipChecks ────────────────────────────────────────────────────────

const row = (ts, extra = {}) => ({ ts, ok: true, mode: 'inject', truncated: { memory: 0, user: 0, key: 0 }, ...extra })

test('flipChecks 负向控制：锚点未确立 ⇒ errors/truncated 都是 na（空窗口不得冒充 pass）', () => {
  const result = judgeFlipChecks({ rows: [row('2026-11-14T01:00:00Z')], flipAt: null, windowStart: 0 })
  assert.equal(result.errors.state, 'na', result.errors.detail)
  assert.equal(result.errorsTransient.state, 'na', result.errorsTransient.detail)
  assert.equal(result.truncated.state, 'na', result.truncated.detail)
  assert.match(result.errors.detail, /翻转锚点未确立/)
})

test('flipChecks 正控：翻转前的历史工件不算数（一次 1553 条截断 + ok:false 都在锚点之前）', () => {
  const flipAt = Date.parse('2026-11-14T02:15:21.082Z')
  const result = judgeFlipChecks({
    rows: [
      row('2026-11-14T00:10:00Z', { ok: false, mode: 'shadow' }),
      row('2026-11-14T01:20:00Z', { truncated: { memory: 1553, user: 0, key: 0 }, mode: 'shadow' }),
      row('2026-11-14T02:15:54.809Z'),
    ],
    flipAt,
    windowStart: 0,
  })
  assert.equal(result.errors.state, 'pass', result.errors.detail)
  assert.equal(result.truncated.state, 'pass', result.truncated.detail)
  assert.match(result.errors.detail, /判据窗口 1 行/)
})

test('flipChecks 负向控制：翻转后的 ok:false ⇒ fail', () => {
  const flipAt = Date.parse('2026-11-14T02:15:21.082Z')
  const result = judgeFlipChecks({
    rows: [row('2026-11-14T02:15:54.809Z'), row('2026-11-14T03:00:00Z', { ok: false, error: 'exit:2' })],
    flipAt,
    windowStart: 0,
  })
  assert.equal(result.errors.state, 'fail', result.errors.detail)
  assert.match(result.errors.detail, /不可恢复失败 1 行/)
  assert.equal(result.errorsTransient.state, 'pass', 'exit:2 不是瞬时失败')
})

test('flipChecks 负向控制：翻转后的整条截断 ⇒ fail', () => {
  const flipAt = Date.parse('2026-11-14T02:15:21.082Z')
  const result = judgeFlipChecks({
    rows: [row('2026-11-14T03:00:00Z', { truncated: { memory: 0, user: 0, key: 3 } })],
    flipAt,
    windowStart: 0,
  })
  assert.equal(result.truncated.state, 'fail', result.truncated.detail)
  assert.match(result.truncated.detail, /丢弃 3 条/)
})

// ── errors 分层（hard vs transient）：2026-11-18 用户拍板 ────────────────────

const FLIP = Date.parse('2026-11-14T02:15:21.082Z')
const NOW = Date.parse('2026-11-17T08:00:00Z')
const timeoutRow = (ts) => row(ts, { ok: false, error: 'timeout' })

test('transient 回归：单发 timeout 且已 >6h 未复发 ⇒ na（不得再抬成 11 条连续红灯）', () => {
  const result = judgeFlipChecks({
    rows: [row('2026-11-16T00:00:00Z'), timeoutRow('2026-11-17T01:01:30Z')],
    flipAt: FLIP,
    windowStart: NOW - 24 * 3600_000,
    now: NOW, // 距 timeout 6.98h
  })
  assert.equal(result.errorsTransient.state, 'na', result.errorsTransient.detail)
  assert.match(result.errorsTransient.detail, /单发事故/)
  assert.equal(result.errors.state, 'pass', 'timeout 不得算进 hard')
})

test('transient 负向控制：单发 timeout 但发生在 ≤6h 内 ⇒ fail（可能仍在持续）', () => {
  const result = judgeFlipChecks({
    rows: [row('2026-11-16T00:00:00Z'), timeoutRow('2026-11-17T04:00:00Z')],
    flipAt: FLIP,
    windowStart: NOW - 24 * 3600_000,
    now: NOW, // 距 timeout 4h
  })
  assert.equal(result.errorsTransient.state, 'fail', result.errorsTransient.detail)
  assert.match(result.errorsTransient.detail, /可能仍在持续/)
})

test('transient 负向控制：窗口内 2 条 timeout ⇒ fail（不是单发事故）', () => {
  const result = judgeFlipChecks({
    rows: [timeoutRow('2026-11-17T01:00:00Z'), timeoutRow('2026-11-17T02:00:00Z')],
    flipAt: FLIP,
    windowStart: NOW - 24 * 3600_000,
    now: NOW,
  })
  assert.equal(result.errorsTransient.state, 'fail', result.errorsTransient.detail)
  assert.match(result.errorsTransient.detail, /不是单发事故/)
})

test('hard 负向控制：没有 error 字段的 ok:false 也算不可恢复 ⇒ fail', () => {
  const result = judgeFlipChecks({
    rows: [{ ts: '2026-11-17T01:00:00Z', ok: false, mode: 'inject', truncated: {} }],
    flipAt: FLIP,
    windowStart: NOW - 24 * 3600_000,
    now: NOW,
  })
  assert.equal(result.errors.state, 'fail', result.errors.detail)
  assert.match(result.errors.detail, /不可恢复失败 1 行/)
})

test('hard 与 transient 互不掩盖：一条 exit:2 + 一条旧 timeout ⇒ hard fail 且 transient na', () => {
  const result = judgeFlipChecks({
    rows: [
      row('2026-11-17T00:30:00Z', { ok: false, error: 'exit:2' }),
      timeoutRow('2026-11-17T01:01:30Z'),
    ],
    flipAt: FLIP,
    windowStart: NOW - 24 * 3600_000,
    now: NOW,
  })
  assert.equal(result.errors.state, 'fail', result.errors.detail)
  assert.equal(result.errorsTransient.state, 'na', result.errorsTransient.detail)
})

// ── probeRenderPath（注入 run，不碰真实数据源） ──────────────────────────────

const snapshot = (tracks) => ({
  ok: true,
  schema: 1,
  cwd: DEFAULT_PRIMARY_CWD,
  branch: 'main',
  tracks,
})
const memoryTrack = {
  mode: 'summary',
  count: 1,
  entries: [{ id: 'aaaa1111', summary: '门禁/工具的判据不得依赖调用者 PATH，必须自己探测能力', content_len: 60 }],
}
const userEntry = { id: 'user-1', summary: '用户偏好：先把证据取回来' }

const okRun = (stdout) => () => ({ status: 0, signal: null, stdout: JSON.stringify(stdout), stderr: '', errorCode: null, errorMessage: null })
const runError = (errorCode, errorMessage = '') => () => ({ status: null, signal: null, stdout: '', stderr: '', errorCode, errorMessage })

test('probe 正控：真实契约 + 非空渲染 ⇒ pass', () => {
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 90_000, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    cwd: DEFAULT_PRIMARY_CWD,
    run: okRun(snapshot({ memory: memoryTrack, user: { mode: 'full', count: 1, entries: [userEntry] } })),
    now: () => 1_000,
  })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /活体路径已证/)
})

test('probe 负向控制：命令不存在 ⇒ na（判不了，不是坏）', () => {
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 90_000, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    run: runError('ENOENT', 'spawn python3 ENOENT'),
  })
  assert.equal(result.verdict, 'na', result.detail)
  assert.match(result.detail, /判不了/)
})

test('probe 负向控制：数据源 ok:false ⇒ fail', () => {
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 90_000, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    run: okRun({ ok: false, schema: 1, error: 'ledger unavailable' }),
  })
  assert.equal(result.verdict, 'fail', result.detail)
  assert.match(result.detail, /not_ok/)
})

test('probe 负向控制：schema 漂移 ⇒ fail', () => {
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 90_000, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    run: okRun(snapshot({})).bind(null),
  })
  assert.equal(result.verdict, 'fail', result.detail, '空 tracks 渲染出空 body 必须 fail')
})

test('probe 负向控制：非零退出 ⇒ fail', () => {
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 90_000, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    run: () => ({ status: 2, signal: null, stdout: '', stderr: 'boom', errorCode: null, errorMessage: null }),
  })
  assert.equal(result.verdict, 'fail', result.detail)
  assert.match(result.detail, /exit|退出/)
})

test('probe 负向控制：体积超标导致整条截断 ⇒ fail', () => {
  const many = {
    mode: 'summary',
    count: 3,
    entries: Array.from({ length: 3 }, (_, i) => ({ id: `id${i}`, summary: 'x'.repeat(200), content_len: 200 })),
  }
  const result = probeRenderPath({
    config: { enabled: true, mode: 'inject', maxChars: 900, maxEntries: 400, timeoutMs: 3_000, snapshotCommand: 'python3 -m x', losMemoryRepo: tmpdir() },
    run: okRun(snapshot({ memory: many })),
  })
  assert.equal(result.verdict, 'fail', result.detail)
  assert.match(result.detail, /截断/)
})

// ── 端到端：真跑子进程，DSH_HOME 指向夹具 ──────────────────────────────────

const BANDS_CHARS = { total: 81_945, memory: 34_696, user: 468, key: 46_289 }

/** 造一套最小宿主状态根。`rows` 是渲染台账行（数组）。 */
function fixtureHome({ rows, memories = {}, evolveRows = [], units = [], profileTag = 'inject' }) {
  const home = tempDir('observe-e2e-')
  const dsh = join(home, '.dsh')
  mkdirSync(join(dsh, 'memory-inject'), { recursive: true })
  mkdirSync(join(dsh, 'memories', 'events'), { recursive: true })
  mkdirSync(join(dsh, 'profiles', 'web'), { recursive: true })
  writeFileSync(join(dsh, 'memory-inject', 'renders-2026-11.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  writeFileSync(join(dsh, 'memories', 'events', 'injections-2026-11.jsonl'), evolveRows.map((r) => JSON.stringify(r)).join('\n'))
  for (const [name, body] of Object.entries(memories)) {
    const target = join(dsh, 'memories', name)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, body)
  }
  const mode = profileTag === 'inject' ? 'inject' : 'shadow'
  writeFileSync(
    join(dsh, 'profiles', 'web', 'cordis.patch.yml'),
    `- id: dsh-memory-inject\n  config:\n    mode: ${mode}\n\n- id: dsh-memory-evolve\n  config:\n    injectMemory: false\n`,
  )
  const db = join(home, 'service.sqlite3')
  const created = spawnSync(
    'sqlite3',
    [db, "create table units(track text, state text);" + units.map((u) => `insert into units values('${u}','active');`).join('')],
    { encoding: 'utf8' },
  )
  assert.equal(created.status, 0, `sqlite3 建夹具库失败：${created.stderr}`)
  return { home, db }
}

function runObserve({ home, db }) {
  const script = new URL('../scripts/observe.mjs', import.meta.url).pathname
  // `--window-hours 24` 与 launchd 作业（observe-run.sh）保持一致；不传会落到 12h 默认窗，
  // 于是"16.3h 空窗"这个夹具本身落在窗外、判据退化（第一版测试就踩到了）。
  const result = spawnSync(process.execPath, [script, '--json', '--no-probe', '--window-hours', '24'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: join(home, '.dsh'), LOS_MEMORY_DB: db },
    timeout: 60_000,
  })
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    /* 断言里会带 stdout */
  }
  return { status: result.status, payload, stdout: result.stdout, stderr: result.stderr }
}

const check = (payload, name) => (payload?.checks ?? []).find((c) => c.name === name)

const injectRow = (ts, extra = {}) => ({
  ts,
  op: 'snapshot.render',
  schema: 1,
  source: 'dsh-memory-inject',
  sessionId: 'session-e2e',
  cwd: DEFAULT_PRIMARY_CWD,
  branch: 'main',
  subagent: false,
  entries: { memory: 340, user: 4, key: 464 },
  chars: { ...BANDS_CHARS },
  keyMode: 'summary',
  memoryMode: 'summary',
  userMode: 'full',
  renderHash: 'abcdef123456',
  callsSinceLast: 20,
  sampled: true,
  tracks: { daily: false, project: false, key: true },
  degraded: [],
  truncated: { memory: 0, user: 0, key: 0 },
  mode: 'inject',
  ok: true,
  error: null,
  ...extra,
})

test('端到端：夜间 16.3h 无渲染 ⇒ rc=0 且 freshness=na（让每晚两条假 red 消失）', (t) => {
  const home = fixtureHome({
    rows: [
      injectRow('2026-11-14T02:15:54.809Z'),
      injectRow(new Date(Date.now() - 16.3 * 3600_000).toISOString()),
    ],
    evolveRows: [{ ts: '2026-11-14T02:00:00.000Z', op: 'injection' }],
    memories: {
      'MEMORY.md': '条目一\n§\n条目二\n',
      'USER.md': '偏好一\n',
      'projects/p1/KEY.md': 'k1\n§\nk2\n§\nk3\n',
      'projects/p1/MEMORY.md': 'm1\n',
    },
    units: ['memory', 'memory', 'user', 'key', 'key', 'key', 'project'],
    profileTag: 'inject',
  })
  t.after(() => dropDir(home.home))
  const { status, payload, stdout } = runObserve(home)
  assert.equal(status, 0, stdout)
  assert.equal(payload?.verdict, 'pass', stdout)
  const freshness = check(payload, 'freshness')
  assert.equal(freshness?.state, 'na', `空窗必须 na，实际：${JSON.stringify(freshness)}`)
  assert.equal(check(payload, 'errors-hard')?.state, 'pass')
  assert.equal(check(payload, 'errors-transient')?.state, 'pass')
  assert.equal(check(payload, 'inject-path')?.state, 'pass')
  // path-probe 被 --no-probe 关掉：必须是 na（而不是 pass），且计入 unjudgeable
  assert.equal(check(payload, 'path-probe')?.state, 'na')
  assert.ok(payload.unjudgeable.some((line) => line.startsWith('freshness')), JSON.stringify(payload.unjudgeable))
})

test('端到端负向控制：空窗 + 翻转后一条 ok:false ⇒ rc=1（真红没被一起治死）', (t) => {
  const home = fixtureHome({
    rows: [
      injectRow('2026-11-14T02:15:54.809Z'),
      injectRow(new Date(Date.now() - 16.3 * 3600_000).toISOString()),
      injectRow(new Date(Date.now() - 15.9 * 3600_000).toISOString(), { ok: false, error: 'snapshot 失败（exit:2）' }),
    ],
    evolveRows: [{ ts: '2026-11-14T02:00:00.000Z', op: 'injection' }],
  })
  t.after(() => dropDir(home.home))
  const { status, payload, stdout } = runObserve(home)
  assert.equal(status, 1, stdout)
  assert.equal(payload?.verdict, 'fail', stdout)
  assert.equal(check(payload, 'errors-hard')?.state, 'fail')
  assert.match(check(payload, 'errors-hard')?.detail ?? '', /不可恢复失败 1 行/)
})

test('端到端负向控制：只有 shadow 行（锚点未确立）⇒ errors/truncated 必须 na，且 inject-path fail', (t) => {
  const home = fixtureHome({
    rows: [
      injectRow('2026-11-14T01:00:00.000Z', { mode: 'shadow', ok: false, error: 'exit:2' }),
      injectRow(new Date(Date.now() - 2 * 3600_000).toISOString(), { mode: 'shadow' }),
    ],
    evolveRows: [{ ts: '2026-11-14T01:30:00.000Z', op: 'injection' }],
    profileTag: 'shadow',
    // 配置也回滚了：config 检查应变红
  })
  t.after(() => dropDir(home.home))
  const { status, payload, stdout } = runObserve(home)
  assert.equal(status, 1, stdout)
  assert.equal(check(payload, 'config')?.state, 'fail', 'mode=shadow 必须判 config fail')
  assert.equal(check(payload, 'inject-path')?.state, 'fail')
  assert.equal(check(payload, 'errors-hard')?.state, 'na', '锚点未确立时不得判 pass（假绿）')
  assert.equal(check(payload, 'errors-transient')?.state, 'na')
  assert.equal(check(payload, 'truncated')?.state, 'na')
})

test('P5 卸载后：evolve 段不存在 ⇒ config 必须 pass（不再要求 injectMemory=false）', (t) => {
  const home = fixtureHome({
    rows: [injectRow(new Date(Date.now() - 2 * 3600_000).toISOString(), { mode: 'inject' })],
    evolveRows: [],
    profileTag: 'inject',
  })
  t.after(() => dropDir(home.home))
  const profile = join(home.home, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
  // 2026-11-29 P5 卸载后的真实形状：只有 inject 段，evolve 整行已删。
  writeFileSync(profile, '- id: dsh-memory-inject\n  config:\n    mode: inject\n')
  const { payload, stdout } = runObserve(home)
  assert.equal(check(payload, 'config')?.state, 'pass', stdout)
  assert.match(check(payload, 'config')?.detail ?? '', /已卸载|不存在|无该段/)
})
