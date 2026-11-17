/**
 * dsh-memory-inject — every model-facing literal, in one place.
 *
 * Source of truth for the wording is `dsh-memory-evolve/lib/i18n.js` (`snap.*`
 * keys, zh variants) — copied here verbatim wherever the sentence still means
 * the same thing after the split, so a reader can diff the two files and see
 * exactly which sentences changed and why. Two deliberate divergences:
 *
 *   1. `section` — evolve's head names the dtodo / skill_manage tools it
 *      registered. Those now live in `dsh-host-tools`; this plugin owns only
 *      the injection face, so the head names only the memory capability.
 *   2. `reviewDue` — segment 6 renders **only** when the ledger says the review is
 *      due (state file written by the daily lifecycle job). This plugin never
 *      counts renders as turns and never claims "due" on its own; missing state
 *      ⇒ no line (三态：不假装到期).
 *
 * Templates use single-brace placeholders (`{branch}`) substituted by
 * {@link fmt}; no `{{double}}` form appears in any literal, and the assembled
 * body is sanitized before it leaves the plugin (host renderer throws on
 * unknown `{{name}}` — evolve issue #53).
 *
 * @module dsh-memory-inject/text
 */

/** Snapshot literals (Chinese is the deployed language; see lib/i18n absence note in README). */
export const TEXT = {
  // 1. session identity
  sessionHead: '## 你的会话 ID（记住它：用它与各模块消息里的 session id 比对判断是谁；回复时也可把此 ID 告知对方）',
  sessionId: '- 你的会话 ID：{id}',

  // 2. long-term memory track
  memoryHeadFull: '## 长期记忆（所有项目、会话都必须遵循）',
  memoryHeadSummary: '## 长期记忆（摘要模式：条目以 `[unit_…]` 账本 id 标注；取正文用 `mem expand --id <unit_…>`，命令见下方「记忆」段）',

  // 3. user profile track
  userHeadFull: '## 用户档案',
  userHeadSummary: '## 用户档案（摘要模式：取正文用 `mem expand --id <unit_…>`，命令见下方「记忆」段）',

  // 4. project KEY track (summary / full × branch-filtered / plain / unresolved)
  keySummaryHead: '## 本项目关键记忆（摘要模式：`[unit_…]` 为账本 id；取正文用 `mem expand --id`）',
  keySummaryBranchHead: '## 本项目关键记忆（摘要模式，当前分支：{branch}；取正文用 `mem expand --id`）',
  keySummaryUnfilteredHead: '## 本项目关键记忆（摘要模式；⚠️ 分支未解析，未按分支过滤；取正文用 `mem expand --id`）',
  keyFullHead: '## 本项目关键记忆（memory 工具 target=key）',
  keyFullBranchHead: '## 本项目关键记忆（memory 工具 target=key；当前分支：{branch}，仅注入匹配分支的条目）',
  keyFullUnfilteredHead: '## 本项目关键记忆（memory 工具 target=key；⚠️ 分支未解析，未按分支过滤）',

  // 5. reading hints + discipline (always injected — fail-open keeps this half)
  section: '## 记忆（memory 工具：长期记忆 / 用户档案 / 本项目关键记忆）',
  readHint: '- 读取：需要时用 memory 工具读取 target=project（项目约定/进展）与 target=daily（今日日志），不要凭猜测回答。本项目关键记忆（target=key）已注入上下文，无需读取。\n'
    + '- 取某条 `[unit_…]` 的正文：`cd ~/syncfolder/project/los-memory && python3 -m memory_tool mem expand --id <unit_…>`（`memory` 工具按 `[id:8hex]` 在 markdown 里查找，解析不了 `unit_` 开头的账本 id）。',
  branchHint: '- 当前 git 分支：**{branch}**（target=key 的记忆按分支过滤注入；写 key 时可用 branches=分支名 限定范围，缺省=全部）',
  turnEnd: '- 每轮收尾分两步（不要把完整回复和写入工具调用放进同一条消息——带工具调用的消息结束不了 turn，会逼出多余收尾）：① 本条消息只发写入工具调用（memory 等，不写正文）；② 下一条消息输出完整回复（无工具调用，结束 turn）。',
  turnEndSubagent: '- 收尾分两步（不要把完整回复和写入工具调用放进同一条消息）：① 本条消息只发写入工具调用（不写正文）；② 下一条消息输出完整回复（无工具调用，结束 turn）。',
  noTimestamp: '- 内容不要自带时间/日期前缀（程序自动盖时间戳）。',
  // 待裁决冲突（来自 payload 的 conflicts.open；0 时这一行不出现）。
  // 为什么放在注入里：它是**唯一还没有消费者**的判据面 —— 写侧接入后，
  // 「同一槽位两条互斥断言」只有模型自己看得见，人不在上下文里。
  conflictNotice:
    '- ⚠️ 记忆里有 {count} 条待裁决冲突（{ids}）：同一槽位存在互斥断言，当前注入的是先落库的那条。用 `los-memory mem conflicts` 看双方与理由，`los-memory mem resolve <id> --action replace|drop|keep_both` 裁决。',

  // 6. review reminder — rendered only when the **ledger** says it is due
  //    (~/.dsh/memory-inject/review-state.json, written by the daily lifecycle job).
  //    Never self-counted here: a render is not a turn, and a reminder that fires
  //    early teaches the model to ignore the next one. Missing state ⇒ no line.
  reviewDue:
    '- ⚠️ 记忆审查到期（上次 {last}；待处理 {actionable} 项，其中 deprecated {deprecated} 条）：先 `cd ~/syncfolder/project/los-memory && python3 -m memory_tool mem conflicts` 看是否有待裁决冲突，再按需整理；做完用 `python3 scripts/lifecycle_metrics.py --mark-reviewed` 记一次。',
}

/**
 * Substitute single-brace `{name}` placeholders.
 * @param {string} template - literal from {@link TEXT}.
 * @param {Record<string, string|number>} vars - values to substitute.
 * @returns {string} the filled literal.
 */
export function fmt(template, vars) {
  return template.replace(/\{([a-z][a-z0-9_]*)\}/gi, (whole, key) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : whole)
}

/**
 * Degrade `{{...}}` so the host's prompt renderer cannot see a template group.
 *
 * The host interpolates every context/section body (`dsh-system-prompt`
 * `interpolate()`): an unregistered `{{name}}` **throws**, and a throwing
 * context fails the step — the session cannot even start, so the model cannot
 * fix it with a tool call (evolve issue #53). Memory bodies are model-authored,
 * so `{{` is always reachable.
 *
 * Degrade-only (never expand): `{{date}}` in a memory entry is a literal fact,
 * not a template. `{{x}}` → `{x}` keeps the meaning and leaves the renderer
 * nothing to parse; a bare `{{` is degraded the same way.
 * @param {string} body - assembled snapshot body.
 * @returns {string} body safe for the host renderer.
 */
export function sanitizeSnapshotBody(body) {
  return String(body)
    .replace(/\{\{\s*([\w.-]+)\s*\}\}/g, '{$1}')
    .replace(/\{\{/g, '{')
}
