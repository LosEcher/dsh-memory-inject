/**
 * `judgeBands` — 三轨字符区间的判定，含三条实测规则：
 *   ① key 轨只属于 primary scope（2026-11-14 假红）；
 *   ② 区间按渲染行自带的 `budget.maxEntries` 分表（2026-12-05：web 600 / desktop 150
 *      共用一份台账，单尺子把 desktop 的调参判成连续 20 次 FAIL）；
 *   ③ 没有 budget 标签的旧行不猜：判 **na**，不冒充 pass，也不判 fail。
 *
 * 这里钉住的负向控制（防止"越改越松"）：
 *   - 150 预算配 web 尺寸的 memory **必须 FAIL**（说明两把尺子没有合并）；
 *   - 600 预算配 desktop 尺寸 **必须 FAIL**（收缩仍要被抓到）；
 *   - 150 行真的缩到 5,000 **必须 FAIL**；
 *   - 没标定过的 budget **必须 FAIL**，不得静默通过。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { judgeBands, DEFAULT_PRIMARY_CWD } from '../scripts/observe.mjs'

const PRIMARY = DEFAULT_PRIMARY_CWD
/** web（600）形状：观测窗基线。 */
const WEB_CHARS = { total: 81_444, memory: 34_696, key: 45_788, user: 468 }
/** desktop（150）形状：2026-12-01 调参后实测。 */
const DESKTOP_CHARS = { total: 31_620, memory: 15_188, key: 15_093, user: 674 }

const row = (cwd, chars = WEB_CHARS, budget = 600) => ({
  ts: '2026-11-14T02:00:00Z',
  cwd,
  chars,
  budget: budget === null ? undefined : { maxEntries: budget, maxChars: 100_000 },
  ok: true,
  mode: 'inject',
})

test('原 bug 正控：最新一行是别的项目（key 很小）不得判 FAIL', () => {
  const result = judgeBands({
    rows: [row(PRIMARY), row('/Users/echerlos/syncfolder/project/cantool', { ...WEB_CHARS, total: 38_952, key: 3_374 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /key=45788@primary/)
  assert.match(result.detail, /不参与判定/)
  assert.match(result.detail, /budget=600/)
})

test('负向控制：primary scope 的 key 真的越界必须 FAIL', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...WEB_CHARS, key: 3_374, total: 38_952 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /key=3374/)
})

test('最新行的 memory 越界必须 FAIL（全局轨）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY), row('/Users/echerlos/syncfolder/project/cantool', { ...WEB_CHARS, memory: 1_200 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /memory=1200/)
})

test('窗口内没有 primary scope 的行 ⇒ na（判不了，不冒充 pass）', () => {
  const result = judgeBands({
    rows: [row('/Users/echerlos/syncfolder/project/cantool', { ...WEB_CHARS, key: 3_374 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'na')
  assert.match(result.detail, /判不了/)
})

test('空输入 ⇒ na，不抛异常', () => {
  assert.equal(judgeBands({ rows: [] }).verdict, 'na')
  assert.equal(judgeBands({}).verdict, 'na')
})

test('目录前缀匹配只认边界（/dsfolderX 不算 primary）', () => {
  const result = judgeBands({
    rows: [row(`${PRIMARY}X`, { ...WEB_CHARS, key: 1 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'na', '前缀不是路径边界时必须当成别的 scope')
})

test('desktop 的 150 预算行通过（2026-12-05 假红正控）', () => {
  const result = judgeBands({ rows: [row(PRIMARY, DESKTOP_CHARS, 150)], primaryCwd: PRIMARY })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /budget=150/)
  assert.match(result.detail, /key=15093@primary/)
})

test('150 预算配 web 尺寸的 memory 必须 FAIL（两把尺子不得合并）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...WEB_CHARS, key: 15_093 }, 150)],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /memory=34696/)
})

test('600 预算配 desktop 尺寸必须 FAIL（收缩仍要被抓到）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...DESKTOP_CHARS, key: 45_788 }, 600)],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /memory=15188/)
})

test('150 行真的缩到 5,000 必须 FAIL（负向控制）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...DESKTOP_CHARS, memory: 5_000, total: 21_432 }, 150)],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /memory=5000/)
})

test('没有 budget 标签的旧行 ⇒ na（不猜、也不判 fail）', () => {
  const result = judgeBands({ rows: [row(PRIMARY, DESKTOP_CHARS, null)], primaryCwd: PRIMARY })
  assert.equal(result.verdict, 'na')
  assert.match(result.detail, /budget 标签/)
})

test('最新行无标签、旧行有标签 ⇒ 仍 na（不能拿旧行冒充现在）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, WEB_CHARS, 600), row(PRIMARY, DESKTOP_CHARS, null)],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'na')
  assert.match(result.detail, /1\/2/)
})

test('没标定过的 budget ⇒ FAIL，不得静默通过', () => {
  const result = judgeBands({ rows: [row(PRIMARY, WEB_CHARS, 300)], primaryCwd: PRIMARY })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /300/)
  assert.match(result.detail, /没标定/)
})

test('key 轨用 primary 行自己的预算：150 的 key 配 150 的尺子', () => {
  const result = judgeBands({
    rows: [
      row('/Users/echerlos/syncfolder/project/cantool', { ...DESKTOP_CHARS, key: 1_500, total: 17_000 }, 150),
      row(PRIMARY, DESKTOP_CHARS, 150),
    ],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /key=15093@primary/)
})

test('key 轨预算与尺寸不匹配必须 FAIL（150 预算配 45,788）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...DESKTOP_CHARS, key: 45_788 }, 150)],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /key=45788/)
})
