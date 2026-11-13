/**
 * diff-ledgers: the shadow-phase comparison gate.
 *
 * Three states, and the negative controls are the point:
 *   - a sizeable char/entry difference MUST go red (both directions);
 *   - a missing/unparseable ledger MUST be exit 2 (判不了), never 0;
 *   - one-sided sessions must NOT be counted as drift (a session that began after
 *     evolve was switched off has no evolve row by construction).
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import {
  compareLedgers, defaultEvolvePath, defaultOursPath, formatReport, latestBySession, main, monthKey, parseLedger,
} from '../scripts/diff-ledgers.mjs'
import { dropDir, tempDir } from './helpers.js'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'diff-ledgers.mjs')

/** Build a ledger row (only the fields the comparison reads). */
function row({ sessionId = 's1', memory = 1, user = 1, key = 1, chars = 1000, ts = '2026-11-13T10:00:00.000Z' } = {}) {
  return { ts, sessionId, entries: { memory, user, key }, chars: { total: chars } }
}

/** Aggregate a list of rows into the shape compareLedgers expects. */
const agg = (rows) => latestBySession(rows)

test('parseLedger：坏行计数但不吞好行（一行坏不毁整本账）', () => {
  const parsed = parseLedger(['{"sessionId":"a"}', 'not json', '', '{"sessionId":"b"}', '[1,2]'].join('\n'))
  assert.equal(parsed.rows.length, 2)
  assert.equal(parsed.badLines, 2)
  assert.equal(parsed.total, 4)
})

test('latestBySession：每会话取 ts 最新的一行（旧行不覆盖新行）', () => {
  const map = latestBySession([
    row({ ts: '2026-11-13T10:00:00.000Z', chars: 1000 }),
    row({ ts: '2026-11-13T12:00:00.000Z', chars: 2000 }),
    row({ ts: '2026-11-13T11:00:00.000Z', chars: 500 }),
    row({ sessionId: 's2', chars: 42 }),
  ])
  assert.equal(map.size, 2)
  assert.equal(map.get('s1').chars, 2000)
  assert.equal(map.get('s2').chars, 42)
})

test('容差内：条目/字符都在窗口里 ⇒ 无 violation', () => {
  const result = compareLedgers({
    evolve: agg([row({ memory: 340, user: 4, key: 450, chars: 77526 })]),
    ours: agg([row({ memory: 350, user: 4, key: 442, chars: 70000 })]),
  })
  assert.deepEqual(result.violations, [])
  assert.equal(result.totals.shared, 1)
  assert.equal(result.sessions[0].ok, true)
})

test('负向控制：条目超 5% ⇒ violation；字符小于 −20% 或大于 +10% 都 ⇒ violation', () => {
  const tooManyEntries = compareLedgers({
    evolve: agg([row({ memory: 100, user: 0, key: 0, chars: 1000 })]),
    ours: agg([row({ memory: 110, user: 0, key: 0, chars: 1000 })]),
  })
  assert.equal(tooManyEntries.violations.length, 1)
  assert.match(tooManyEntries.violations[0].reasons.join(''), /条目数差异/)

  const tooSmall = compareLedgers({
    evolve: agg([row({ chars: 1000 })]),
    ours: agg([row({ chars: 700 })]),
  })
  assert.equal(tooSmall.violations.length, 1)
  assert.match(tooSmall.violations[0].reasons.join(''), /字符数差异/)

  const tooBig = compareLedgers({
    evolve: agg([row({ chars: 1000 })]),
    ours: agg([row({ chars: 1200 })]),
  })
  assert.equal(tooBig.violations.length, 1, '比 evolve 更大也必须红（−20%~+10% 是双边窗口）')
})

test('零值边界：evolve=0 与 ours=0 ⇒ 合规；evolve=0 而 ours>0 ⇒ violation', () => {
  const bothEmpty = compareLedgers({
    evolve: agg([row({ memory: 0, user: 0, key: 0, chars: 0 })]),
    ours: agg([row({ memory: 0, user: 0, key: 0, chars: 0 })]),
  })
  assert.deepEqual(bothEmpty.violations, [])

  const invented = compareLedgers({
    evolve: agg([row({ memory: 0, user: 0, key: 0, chars: 0 })]),
    ours: agg([row({ memory: 1, user: 0, key: 0, chars: 10 })]),
  })
  assert.equal(invented.violations.length, 1)
})

test('单侧会话不算漂移（shadow 期间新会话没有 evolve 行是构造性的）', () => {
  const result = compareLedgers({
    evolve: agg([row({ sessionId: 'old' })]),
    ours: agg([row({ sessionId: 'old' }), row({ sessionId: 'new' })]),
  })
  assert.deepEqual(result.violations, [])
  assert.deepEqual(result.oneSided.map((item) => item.side), ['ours-only'])
  assert.match(formatReport(result), /one-sided/)
})

test('单侧会话只汇总不刷屏（台账每月几百个会话，逐条打印等于没有输出）', () => {
  const evolve = new Map()
  const ours = new Map()
  for (let index = 0; index < 50; index += 1) {
    evolve.set(`session-${index}`, { sessionId: `session-${index}`, entries: 3, chars: 300, ts: '2026-11-13T10:00:00.000Z', rows: 1 })
  }
  ours.set('shared', { sessionId: 'shared', entries: 3, chars: 300, ts: '2026-11-13T10:00:00.000Z', rows: 1 })
  evolve.set('shared', { sessionId: 'shared', entries: 3, chars: 300, ts: '2026-11-13T10:00:00.000Z', rows: 1 })
  const result = compareLedgers({ evolve, ours })
  assert.equal(result.oneSided.length, 50)
  assert.equal(result.violations.length, 0)
  const report = formatReport(result, { top: 5 })
  assert.ok(report.split('\n').length < 20, `报告行数过多：\n${report}`)
  assert.match(report, /one-sided: 50 session/)
})

test('默认路径与月份口径：两侧都按月分文件', () => {
  const month = '2026-11'
  assert.match(defaultEvolvePath(month), new RegExp(`memories/events/injections-${month}\\.jsonl$`))
  assert.match(defaultOursPath(month), new RegExp(`memory-inject/renders-${month}\\.jsonl$`))
  assert.match(monthKey(new Date('2026-03-09T12:00:00.000Z').getTime() + new Date().getTimezoneOffset() * 60_000), /^2026-03$/)
})

/** Write one JSONL ledger from rows. */
function writeLedger(path, rows) {
  writeFileSync(path, `${rows.map((item) => JSON.stringify(item)).join('\n')}\n`)
}

test('CLI 三态退出码：0 容差内 / 1 超容差 / 2 判不了（缺文件）', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const evolve = join(dir, 'injections-2026-11.jsonl')
  const ours = join(dir, 'renders-2026-11.jsonl')

  writeLedger(evolve, [row({ chars: 1000 })])
  writeLedger(ours, [row({ chars: 950 })])
  const ok = spawnSync('node', [SCRIPT, '--evolve', evolve, '--ours', ours, '--json'], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(JSON.parse(ok.stdout).verdict, 'ok')

  writeLedger(ours, [row({ chars: 500 })])
  const over = spawnSync('node', [SCRIPT, '--evolve', evolve, '--ours', ours, '--json'], { encoding: 'utf8' })
  assert.equal(over.status, 1, over.stderr)
  assert.equal(JSON.parse(over.stdout).verdict, 'over-tolerance')

  const missing = spawnSync('node', [SCRIPT, '--evolve', evolve, '--ours', join(dir, 'nope.jsonl')], { encoding: 'utf8' })
  assert.equal(missing.status, 2, '缺文件必须判不了（不是 0，也不是 1）')
  assert.match(missing.stderr, /判不了/)

  writeFileSync(evolve, 'not json\n')
  const broken = spawnSync('node', [SCRIPT, '--evolve', evolve, '--ours', ours], { encoding: 'utf8' })
  assert.equal(broken.status, 2, '没有可解析行也必须判不了')
})

test('main() 直接可调用（供测试/其他脚本消费），返回退出码而不是 process.exit', (t) => {
  const dir = tempDir()
  t.after(() => dropDir(dir))
  const evolve = join(dir, 'e.jsonl')
  const ours = join(dir, 'o.jsonl')
  writeLedger(evolve, [row({ chars: 1000 })])
  writeLedger(ours, [row({ chars: 1000 })])
  assert.equal(main(['--evolve', evolve, '--ours', ours]), 0)
  assert.equal(main(['--evolve', evolve, '--ours', join(dir, 'missing.jsonl')]), 2)
})
