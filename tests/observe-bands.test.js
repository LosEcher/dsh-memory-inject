/**
 * `judgeBands` — 三轨字符区间的判定，含"key 轨只属于 primary scope"这条实测规则。
 *
 * 为什么单独测这个纯函数：它第一版把 dsfolder 的 key 区间无条件套在*最新一行*上，
 * 而同宿主上 cantool 会话的 key 轨只有 3,374 字符 ⇒ 观测器报 FAIL。那是**假红**，
 * 而假红会让真红没人看。规则改成两层后，这里钉住三件事：
 *   ① 别的 scope 的小 key 轨**不得**判 FAIL（原 bug 的正控）；
 *   ② primary scope 的 key 越界**必须**判 FAIL（负向控制，防止"永远 pass"）；
 *   ③ 窗口里没有 primary scope 的行时判 **na**，不冒充通过。
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { judgeBands, DEFAULT_PRIMARY_CWD } from '../scripts/observe.mjs'

const PRIMARY = DEFAULT_PRIMARY_CWD
const OK_CHARS = { total: 81_444, memory: 34_696, key: 45_788, user: 468 }

const row = (cwd, chars = OK_CHARS) => ({ ts: '2026-11-14T02:00:00Z', cwd, chars, ok: true, mode: 'inject' })

test('原 bug 正控：最新一行是别的项目（key 很小）不得判 FAIL', () => {
  const result = judgeBands({
    rows: [row(PRIMARY), row('/Users/echerlos/syncfolder/project/cantool', { ...OK_CHARS, total: 38_952, key: 3_374 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'pass', result.detail)
  assert.match(result.detail, /key=45788@primary/)
  assert.match(result.detail, /不参与判定/)
})

test('负向控制：primary scope 的 key 真的越界必须 FAIL', () => {
  const result = judgeBands({
    rows: [row(PRIMARY, { ...OK_CHARS, key: 3_374, total: 38_952 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /key=3374/)
})

test('全局轨每一行都要在区间内（memory 越界必须 FAIL，与 scope 无关）', () => {
  const result = judgeBands({
    rows: [row(PRIMARY), row('/Users/echerlos/syncfolder/project/cantool', { ...OK_CHARS, memory: 1_200 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'fail')
  assert.match(result.detail, /memory=1200/)
})

test('窗口内没有 primary scope 的行 ⇒ na（判不了，不冒充 pass）', () => {
  const result = judgeBands({
    rows: [row('/Users/echerlos/syncfolder/project/cantool', { ...OK_CHARS, key: 3_374 })],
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
    rows: [row(`${PRIMARY}X`, { ...OK_CHARS, key: 1 })],
    primaryCwd: PRIMARY,
  })
  assert.equal(result.verdict, 'na', '前缀不是路径边界时必须当成别的 scope')
})
