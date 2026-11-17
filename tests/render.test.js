/**
 * Renderer: segment order, empty/absent tracks, degraded branch, truncation,
 * full mode, and the `{{` degradation (evolve issue #53).
 *
 * The renderer is pure — no process, no fs — so every case here runs the same
 * code path the host calls, with only the snapshot object varying.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SEGMENT_ORDER, renderSnapshotBody } from '../lib/render.js'
import { TEXT } from '../lib/text.js'
import { resolveConfig } from '../lib/config.js'
import { fixture } from './helpers.js'

const CWD = '/Users/echerlos/syncfolder/project/dsfolder'

/** Render helper with defaults matching the host call. */
function render(snapshot, { config = {}, sessionId = 'sess-1', cwd = CWD, origin = null, reviewState = null } = {}) {
  return renderSnapshotBody({ config: resolveConfig(config), snapshot, sessionId, cwd, origin, reviewState })
}

/** A review-state payload the daily lifecycle job would write when a review is due. */
const DUE_STATE = {
  generatedAt: '2026-11-18T00:00:00Z',
  lastReviewedAt: '2026-10-19T00:00:00Z',
  dueAt: '2026-11-18T00:00:00Z',
  due: true,
  findings: { sameSlotMultiActive: 1, supersedesEdgeUnresolved: 0, deprecated: 9 },
  reviewIntervalDays: 30,
}

test('① 六段齐全且顺序正确（会话 → 长期记忆 → 用户档案 → 关键记忆 → 纪律 → 审查）', () => {
  const { text, meta } = render(fixture('snapshot-normal.json'), { config: { reviewReminder: true }, reviewState: DUE_STATE })
  assert.deepEqual(meta.segments, ['session', 'memory', 'user', 'key', 'discipline', 'review'])
  assert.deepEqual(meta.segments, SEGMENT_ORDER.filter((name) => meta.segments.includes(name)))
  const anchors = [
    '## 你的会话 ID',
    '## 长期记忆（摘要模式',
    '## 用户档案',
    '## 本项目关键记忆',
    '## 记忆（memory 工具',
    '- ⚠️ 记忆审查到期',
  ]
  const positions = anchors.map((anchor) => text.indexOf(anchor))
  positions.forEach((position, index) => assert.ok(position >= 0, `缺少段：${anchors[index]}`))
  for (let index = 1; index < positions.length; index += 1) {
    assert.ok(positions[index] > positions[index - 1], `段顺序错：${anchors[index]} 应排在 ${anchors[index - 1]} 之后`)
  }
})

test('normal fixture：三轨条目数与摘要逐条出现（无正文时一律带 id，保住 expand 手柄）', () => {
  const snapshot = fixture('snapshot-normal.json')
  const { text, meta } = render(snapshot)
  assert.deepEqual(meta.entries, { memory: 3, user: 2, key: 3 })
  assert.deepEqual(meta.truncated, { memory: 0, user: 0, key: 0 })
  assert.deepEqual(meta.modes, { memory: 'summary', user: 'full', key: 'summary' })
  for (const track of ['memory', 'user', 'key']) {
    const mode = snapshot.tracks[track].mode
    for (const entry of snapshot.tracks[track].entries) {
      // 每条都带 id：正文不在 payload 里，摘要 + expand 手柄是模型唯一的取全文路径
      const bullet = `- [${entry.id}] ${entry.summary}`
      assert.ok(text.includes(bullet), `${track} 缺条目 ${entry.id}（mode=${mode}）`)
    }
  }
  assert.ok(text.includes('- 你的会话 ID：sess-1'))
  assert.ok(text.includes('- 当前 git 分支：**main**'))
  assert.ok(text.includes(TEXT.turnEnd))
  assert.ok(text.includes(TEXT.noTimestamp))
})

test('⑧ 空 tracks ⇒ 不输出空段标题（空态与"本快照不覆盖"不得长得一样）', () => {
  const { text, meta } = render(fixture('snapshot-empty.json'))
  assert.deepEqual(meta.segments, ['session', 'discipline'])
  assert.equal(text.includes('## 长期记忆'), false)
  assert.equal(text.includes('## 用户档案'), false)
  assert.equal(text.includes('## 本项目关键记忆'), false)
  assert.ok(text.includes(TEXT.readHint), '纪律段必须仍在（fail-open 的另一半）')
})

test('⑤ degraded:["branch_unresolved"] ⇒ key 段标注"未按分支过滤"，且不声称分支', () => {
  const { text, meta } = render(fixture('snapshot-degraded.json'))
  assert.ok(meta.degraded.includes('branch_unresolved'))
  assert.ok(text.includes('未按分支过滤'))
  assert.equal(text.includes('当前分支：'), false)
  assert.equal(text.includes('- 当前 git 分支：'), false, 'branch=null 时不注入分支行')
  assert.deepEqual(meta.entries, { memory: 1, user: 0, key: 2 })
})

test('⑥ 超 maxChars ⇒ 截断且不留半条（每行都是完整条目；第三轨可能整段不出）', () => {
  const snapshot = fixture('snapshot-normal.json')
  const { text, meta } = render(snapshot, { config: { maxChars: 900 } })
  assert.ok(text.length <= 900, `正文 ${text.length} 超过 maxChars=900`)
  const totalTruncated = meta.truncated.memory + meta.truncated.user + meta.truncated.key
  assert.ok(totalTruncated > 0, '必须记录被截断的条目数')

  // Every rendered bullet must be a whole line that exists verbatim in the fixture.
  const allEntries = Object.values(snapshot.tracks).flatMap((track) => track.entries)
  const bullets = text.split('\n').filter((line) => line.startsWith('- ['))
  assert.ok(bullets.length > 0, '至少渲染出一条')
  for (const bullet of bullets) {
    const match = /^- \[([0-9a-z]+)\] (.*)$/.exec(bullet)
    assert.ok(match, `条目行格式不完整：${bullet}`)
    const entry = allEntries.find((candidate) => candidate.id === match[1])
    assert.ok(entry, `截断产出了不存在的 id：${match[1]}`)
    assert.equal(match[2], entry.summary, `截断产出了半条摘要：${match[1]}`)
  }
})

test('⑥b maxEntries ⇒ 每轨条目上限生效，并记录被丢弃数', () => {
  const { text, meta } = render(fixture('snapshot-normal.json'), { config: { maxEntries: 2 } })
  assert.equal(meta.entries.memory, 2)
  assert.equal(meta.truncated.memory, 1)
  assert.equal(text.includes('3333cccc'), false, '第三条不得出现')
})

test('cwd 缺失 ⇒ 跳过 key 轨并置 degraded=cwd_unresolved（不拿 process.cwd() 猜）', () => {
  const { text, meta } = render(fixture('snapshot-normal.json'), { cwd: null })
  assert.equal(text.includes('## 本项目关键记忆'), false)
  assert.ok(meta.degraded.includes('cwd_unresolved'))
  assert.equal(meta.keyTrack, 'skipped:cwd_unresolved')
  assert.deepEqual(meta.entries, { memory: 3, user: 2, key: 0 })
})

test('injectKeyTrack=false ⇒ 不渲染 key 轨，也不算降级（配置选择 ≠ 判不了）', () => {
  const { text, meta } = render(fixture('snapshot-normal.json'), { config: { injectKeyTrack: false } })
  assert.equal(text.includes('## 本项目关键记忆'), false)
  assert.equal(meta.keyTrack, 'disabled')
  assert.deepEqual(meta.degraded, [])
})

test('标题必须描述下面真有什么：有正文才用 full 标题，无正文一律用带 expand 提示的摘要标题', () => {
  // 现行契约：正文永不随 payload 旅行（los-memory「正文不返回，走 expand」），
  // 所以真实数据永远走摘要标题——标题若说「全文在此」，模型就不会 expand 了。
  const real = render(fixture('snapshot-normal.json'))
  assert.ok(real.text.includes('## 长期记忆（摘要模式：条目以 `[unit_…]` 账本 id 标注'))
  assert.ok(real.text.includes('## 用户档案（摘要模式：取正文用 `mem expand --id'), 'user 轨即使 mode=full 也必须是摘要标题')
  // 2026-11-16：取正文的可达路径必须点名 `mem expand`——在册的 `memory` 工具只认
  // markdown 里的 `[id:8hex]`，解析不了注入给出的 `unit_<12hex>` 账本 id（判据
  // `expand_path`，见 los-memory/docs/design/evolve-replacement-plan.md §7.4）。
  assert.ok(real.text.includes('mem expand --id'), '读取说明必须给出可执行的取正文命令')
  assert.ok(real.text.includes('摘要模式，当前分支：main'), 'key 轨同样')
  assert.deepEqual(real.meta.bodiesInjected, { memory: 0, user: 0, key: 0 }, '零正文注入 = 与契约一致')

  // 前向兼容：若某天 payload 真的带上正文，标题必须跟着变成 full 标题。
  const withBodies = render(fixture('snapshot-full.json'))
  assert.ok(withBodies.text.includes('## 长期记忆（所有项目、会话都必须遵循）'))
  assert.ok(withBodies.text.includes('## 用户档案'))
  assert.ok(withBodies.text.includes('- 门禁/工具的判据不得依赖调用者 PATH，必须自己探测能力；失败注入要用可控夹具。'))
  assert.equal(withBodies.text.includes('[1111aaaa]'), false, '有正文时不展示身份证')
  assert.ok(withBodies.text.includes('- [2222bbbb] 退出码三态的短摘要'), '同轨内缺正文的条目仍带 id（不丢 expand 手柄）')
  assert.deepEqual(withBodies.meta.bodiesInjected, { memory: 1, user: 1, key: 1 })
})

test('⑨ {{x}} 必须降级成 {x}：整段不含 {{（宿主渲染器遇未知变量会 throw）', () => {
  const { text } = render(fixture('snapshot-hostile.json'))
  assert.equal(text.includes('{{'), false, '离开插件前不得残留 {{')
  assert.ok(text.includes('- [aaaa1111] 会话头事实：x-opencode-session: {session}'))
  assert.ok(text.includes('{ date }') === false || text.includes('{date}'), '{{ date }} 降级后是 {date}')
  assert.ok(text.includes('残留 { 也必须在离开插件前降级'), '裸 {{ 也要降级')
})

test('⑨b 真实宿主渲染器对照：净化后的正文可渲染，未净化的 {{x}} 必须 throw（负向控制）', async (t) => {
  const modulePath = process.env.DSH_HOST_SYSTEM_PROMPT
    ?? join(homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-system-prompt', 'lib', 'index.js')
  let host
  try {
    host = await import(pathToFileURL(modulePath).href)
  } catch {
    // Judge must not depend on this machine's install layout: skip (not pass)
    // when the host renderer is unavailable, and say why.
    t.skip(`未找到宿主渲染器（${modulePath}）——环境相关，跳过而不是假绿`)
    return
  }
  const assembly = (text) => ({ sections: [], contexts: [{ name: 'memory:snapshot', text }], variables: {}, tools: [] })
  const { text } = render(fixture('snapshot-hostile.json'))
  const rendered = host.renderContextSections(assembly(text))
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].text, text, 'interpolate 之后文本应逐字不变（没有可解析的模板组）')

  // Negative control: the very text WITHOUT degradation makes the real host
  // renderer throw — this is what issue #53 was, and why sanitizing matters.
  assert.throws(() => host.renderContextSections(assembly('- [x] 残留 {{session}}')), /unknown prompt variable/)
})

test('subagent 会话 ⇒ 收尾用简版文案（不向用户交付的长版职责不出现）', () => {
  const { text } = render(fixture('snapshot-normal.json'), { origin: 'subagent' })
  assert.ok(text.includes(TEXT.turnEndSubagent))
  assert.equal(text.includes(TEXT.turnEnd), false)
})

test('⑥ 审查段由台账驱动：只在 due=true 时出现，缺台账/未到期一律不出现（不假装到期）', () => {
  const due = render(fixture('snapshot-normal.json'), { config: { reviewReminder: true }, reviewState: DUE_STATE })
  assert.ok(due.text.includes('记忆审查到期'), due.text.slice(0, 200))
  assert.ok(due.text.includes('天前'), 'ago 用词，不渲染裸时间戳')
  assert.equal(due.meta.reviewReminder, 'due')

  const notDue = render(fixture('snapshot-normal.json'), {
    config: { reviewReminder: true },
    reviewState: { ...DUE_STATE, due: false },
  })
  assert.equal(notDue.text.includes('记忆审查到期'), false, '未到期不得渲染提醒')
  assert.equal(notDue.meta.reviewReminder, 'not-due')

  const noState = render(fixture('snapshot-normal.json'), { config: { reviewReminder: true } })
  assert.equal(noState.text.includes('记忆审查到期'), false, '缺台账 ⇒ 不渲染（三态，不是"没到期"）')
  assert.equal(noState.meta.reviewReminder, 'no-state')

  const off = render(fixture('snapshot-normal.json'), { reviewState: DUE_STATE })
  assert.equal(off.text.includes('记忆审查到期'), false)
  assert.equal(off.meta.reviewReminder, 'off')
})

test('不变量：每个记忆段标题要么带 expand 提示，要么该段真有正文（防"标题说全文在此其实是摘要"）', () => {
  for (const name of ['snapshot-normal.json', 'snapshot-empty.json', 'snapshot-degraded.json', 'snapshot-full.json']) {
    const snapshot = fixture(name)
    const { text, meta } = render(snapshot)
    const headings = text.split('\n').filter((line) => line.startsWith('## ') && !line.startsWith('## 你的会话') && !line.startsWith('## 记忆（memory 工具'))
    for (const heading of headings) {
      const track = heading.includes('长期记忆') ? 'memory' : heading.includes('用户档案') ? 'user' : 'key'
      const hasExpandHint = heading.includes('expand')
      const bodies = meta.bodiesInjected[track] > 0
      assert.ok(hasExpandHint || bodies, `${name}: 标题「${heading}」既无 expand 提示也没有正文（模型将拿不到全文）`)
    }
  }
})

test('TEXT 字面量自检：任何文案里都不得出现 {{（防未来改动把 #53 种回来）', () => {
  for (const [key, literal] of Object.entries(TEXT)) {
    assert.equal(typeof literal, 'string', `${key} 必须是字符串`)
    assert.equal(literal.includes('{{'), false, `${key} 含 {{，会触发宿主渲染器 throw`)
  }
})

test('snapshot 为 null（采集失败）⇒ 仍输出会话段 + 纪律段，无任何记忆段', () => {
  const { text, meta } = renderSnapshotBody({ config: resolveConfig({}), snapshot: null, sessionId: 'sess-1', cwd: CWD })
  assert.deepEqual(meta.segments, ['session', 'discipline'])
  assert.ok(text.includes('## 你的会话 ID'))
  assert.equal(text.includes('## 长期记忆'), false)
  assert.equal(text.includes('## 本项目关键记忆'), false)
  assert.ok(text.includes(TEXT.turnEnd))
})

test('冲突提示：只有 payload 明确给出 open>0 才渲染（且带可操作 id）', () => {
  const snapshot = structuredClone(fixture('snapshot-normal.json'))
  snapshot.conflicts = { open: 2, ids: ['conflict-7', 'conflict-9'], known: true }
  const { text } = render(snapshot)
  assert.ok(text.includes('2 条待裁决冲突'), '应渲染冲突计数')
  assert.ok(text.includes('conflict-7'), '应给出可操作的 id')
  assert.ok(text.includes('mem resolve'), '应给出裁决命令')
})

test('冲突提示负向控制：字段缺失 / open=0 / 形状坏 都不渲染（不冒充"没有冲突"）', () => {
  const missing = structuredClone(fixture('snapshot-normal.json'))
  delete missing.conflicts
  assert.ok(!render(missing).text.includes('待裁决冲突'))

  const zero = structuredClone(fixture('snapshot-normal.json'))
  zero.conflicts = { open: 0, ids: [], known: true }
  assert.ok(!render(zero).text.includes('待裁决冲突'))

  const malformed = structuredClone(fixture('snapshot-normal.json'))
  malformed.conflicts = { open: '2', ids: 'conflict-1' }
  assert.ok(!render(malformed).text.includes('待裁决冲突'), '类型不对时宁可不提示，也不能瞎猜')
})
