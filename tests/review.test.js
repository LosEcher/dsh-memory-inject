/**
 * review.js — the review-due line is driven by a **ledger**, not by counting renders.
 *
 * Why these are the checks that matter: a reminder that claims "due" when it is not
 * is more expensive than no reminder (it teaches the model to ignore the next one),
 * and "no state file" must never be read as "not due" **or** as "due". Three states,
 * each with a negative control.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseReviewState, readReviewState, reviewLine, reviewStatus, agoWords } from '../lib/review.js'
import { TEXT } from '../lib/text.js'

const STATE = {
  schema: 1,
  generatedAt: '2026-11-18T00:00:00Z',
  lastReviewedAt: '2026-10-19T00:00:00Z',
  dueAt: '2026-11-18T00:00:00Z',
  due: true,
  findings: { sameSlotMultiActive: 1, supersedesEdgeUnresolved: 0, deprecated: 9 },
  reviewIntervalDays: 30,
}

test('① parse：合法 → 结构化；schema 不符/非对象/坏 JSON → null', () => {
  const ok = parseReviewState(JSON.stringify(STATE))
  assert.equal(ok.due, true)
  assert.equal(ok.findings.deprecated, 9)

  assert.equal(parseReviewState(''), null)
  assert.equal(parseReviewState('not json'), null)
  assert.equal(parseReviewState(JSON.stringify({ ...STATE, schema: 2 })), null, 'schema 漂移 ⇒ 判不了')
  assert.equal(parseReviewState(JSON.stringify('x')), null)
})

test('② parse：`due` 必须是显式 true（undefined/1/"true" 都不算）', () => {
  for (const due of [undefined, 1, 'true', null]) {
    const parsed = parseReviewState(JSON.stringify({ ...STATE, due }))
    assert.equal(parsed.due, false, `due=${String(due)} 不得被当成到期`)
  }
})

test('③ read：文件缺失/读不了 ⇒ null（不是抛错，也不是空状态）', () => {
  assert.equal(readReviewState({ path: '/nonexistent/review-state.json' }), null)
  assert.equal(readReviewState({
    path: '/x',
    readFile: () => { throw new Error('EACCES') },
  }), null)
  assert.ok(readReviewState({ path: '/x', readFile: () => JSON.stringify(STATE) }))
})

test('④ reviewLine：due=true 才出行；文案带 ago 词与可操作项数，不出现裸时间戳', () => {
  const now = new Date('2026-11-18T12:00:00Z')
  const line = reviewLine({ state: parseReviewState(JSON.stringify(STATE)), now, text: TEXT.reviewDue })
  assert.ok(line && line.includes('记忆审查到期'))
  assert.ok(line.includes('30 天前'), line)
  assert.ok(line.includes('待处理 1 项'), 'actionable = multiActive + unresolved')
  assert.equal(/\d{4}-\d{2}-\d{2}T/.test(line), false, '不得渲染裸 ISO 时间戳')
})

test('⑤ reviewLine：due=false / 无状态 ⇒ null（负向控制：不假装到期）', () => {
  const now = new Date('2026-11-18T12:00:00Z')
  assert.equal(reviewLine({ state: { ...STATE, due: false }, now, text: TEXT.reviewDue }), null)
  assert.equal(reviewLine({ state: null, now, text: TEXT.reviewDue }), null)
  assert.equal(reviewLine({ state: STATE, now, text: TEXT.reviewDue }).includes('没有记录'), false,
    '有 lastReviewedAt 时不得说"没有记录"')
})

test('⑥ reviewLine：从未审查过（lastReviewedAt=null）时用"没有记录"，不编造日期', () => {
  const line = reviewLine({
    state: parseReviewState(JSON.stringify({ ...STATE, lastReviewedAt: null })),
    now: new Date('2026-11-18T12:00:00Z'),
    text: TEXT.reviewDue,
  })
  assert.ok(line.includes('没有记录'), line)
})

test('⑦ agoWords：未来时间夹到"今天"（不出现负数天）', () => {
  const now = new Date('2026-11-18T12:00:00Z')
  assert.equal(agoWords('2026-11-18T00:00:00Z', now), '今天')
  assert.equal(agoWords('2026-11-17T00:00:00Z', now), '1 天前')
  assert.equal(agoWords('2026-12-01T00:00:00Z', now), '今天', '未来时间不得渲染成负天数')
  assert.equal(agoWords('bogus', now), null)
})

test('⑧ reviewStatus：off / no-state / not-due / due 四态分开（每种一句话）', () => {
  assert.equal(reviewStatus({ enabled: false, state: STATE }), 'off')
  assert.equal(reviewStatus({ enabled: true, state: null }), 'no-state')
  assert.equal(reviewStatus({ enabled: true, state: { ...STATE, due: false } }), 'not-due')
  assert.equal(reviewStatus({ enabled: true, state: STATE }), 'due')
})
