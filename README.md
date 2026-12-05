# dsh-memory-inject

DeepSeek Harness 宿主薄插件：承接 `dsh-memory-evolve` 的 **system prompt 记忆注入面**。

evolve 卸载后，注入面是**唯一的注入者**——los-memory 是 pull 检索（模型主动查），
没有这一段，模型根本不知道自己记得什么。本插件只做这一件事：把
`mem snapshot --json` 快照渲染成 evolve 原有的 6 段文本，注册到
`ctx.systemPrompt.context({ name: 'memory:snapshot', order: 500 })`。

- **两种模式**（`mode`）：`shadow`（默认）= 只渲染 + 记账、**绝不注入**；`inject` = 注册
  prompt context 真正注入。影子期靠它和 evolve 并跑而不用改一个字的 prompt。
- **不注册任何 agent 工具**，不接管 `memory` / `dtodo` / `skill_manage` 这些名字
  （写工具归 `dsh-host-tools` 与 M1/P4；见 `cordis.patch.yml` 的互斥告警）。
- **不写** `~/.dsh/memories`（P2 硬约束）：自己的渲染台账落在 `~/.dsh/memory-inject/`。
- Host-only：无 client 半包、无 web 路由、无设置面板。

## 两种模式（`mode`，默认 `shadow`）

| mode | 行为 | 用哪个宿主缝 |
| --- | --- | --- |
| `shadow`（默认） | 渲染 + 写台账，**不调用 `ctx.systemPrompt.context`**（零注入） | 监听只读瀑布 `system-prompt/assemble`，**原样返回**收到的 assembly |
| `inject` | 注册 `memory:snapshot`（order 500）并注入渲染文本 | `ctx.systemPrompt.context` |

为什么默认 shadow：影子期必须能在 evolve 还在的时候把本插件装上去比对，而一旦注入就会
变成两段记忆同时进上下文（哪段生效取决于加载顺序）。`shadow` 让「装上去观察」与
「切过去」变成两个独立、可回滚的动作。shadow 模式下**异常只能影响一行台账**——它返回的
永远是它收到的那个 assembly（测试里有专门用例）。

## 渲染台账（`~/.dsh/memory-inject/renders-YYYY-MM.jsonl`）

按月分文件，一行一次 render 调用，字段名与 evolve 的注入账本同构，便于机械 diff：

```json
{"ts":"2026-11-13T13:17:28.248Z","op":"snapshot.render","schema":1,"source":"dsh-memory-inject",
 "sessionId":"e779edb1-0793-47a0-b2e9-8ddc4d260c70","cwd":"/Users/echerlos/syncfolder/project/dsfolder",
 "branch":"main","subagent":false,"entries":{"memory":3,"user":2,"key":3},
 "chars":{"total":1065,"key":246,"memory":205,"user":130},
 "keyMode":"summary","memoryMode":"summary","userMode":"full","renderHash":"3b24c70e132c",
 "callsSinceLast":1,"sampled":false,"tracks":{"daily":false,"project":false,"key":true},
 "degraded":[],"truncated":{"memory":0,"user":0,"key":0},"mode":"shadow","ok":true,"error":null}
```

三条口径（都与 evolve 对过）：

1. **一行 = 一次 render 调用，不是一次注入**（所以 `op` 是 `snapshot.render`；宿主只在其认为
   文本变了时才物化）。
2. **按 `renderHash` 采样**：内容没变时每 20 次调用才落一行（`sampled:true`），被折叠的
   调用数记在 `callsSinceLast` 里（`Σ callsSinceLast` = 真实调用密度）。
3. `tracks` 描述**这一行渲染包含哪些轨**：`daily`/`project` 恒 `false`（快照从不含这两轨的
   内容，纪律段只教模型怎么读），`key` 取决于 KEY 轨是否真的注入了。

比 Lead 给的样例多两个字段：`ok` 与 `error` —— 没有它们，「采集失败」与「库是空的」在
台账上长得一模一样（正是本项目反复点名的「空态 vs 故障态」陷阱）。采集失败时
`ok:false`、`error` 是原因词（`timeout` / `exit:2` / `json` …），`entries` 全 0 而 `chars`
仍 > 0（纪律段在）。

台账写失败**不影响**注入或 shadow 的 assembly：返回失败对象、日志只提示一次（有测试用
「把 ledger 目录换成一个同名文件」制造失败——任何 uid 都成立，不用 chmod）。

## 数据源契约（与 los-memory 侧约定并冻结）

```
python3 -m memory_tool mem snapshot --json [--cwd <abs>] [--branch main] \
        [--max-entries N] [--max-chars N]
→ {"ok":true,"schema":1,"cwd":…,"branch":"main"|null,
   "project":"<sha1(cwd)[:12]>","project_slug":"dsfolder"|null,
   "tracks":{"memory":{"mode":"summary|full","count":339,
                       "entries":[{"id":"…","summary":"…","content_len":123}],
                       "truncated":0},
             "user":{…},
             "key":{…,"branch_filtered":true}},
   "daily":{"date":"…","count":12},"project_log":{"count":2772},
   "slots":{…},"degraded":["branch_unresolved"]}
```

**`mode` 不是「正文注入开关」**——los-memory 的实现（commit `150e2b8`）明确
「正文不返回（省 token，全文走 expand）」：`mode` 只是**轨道体积判定**
（整条轨按阈值能不能全量注入），`entries[]` 永远只有 `id` + `summary` + `content_len`。
所以本插件的渲染规则是**数据驱动**的：

| payload 里有什么 | 本插件渲染 |
| --- | --- |
| 只有 `summary`（今天全部情形） | `- [id] 摘要`，标题带 `expand` 提示 |
| 某个条目带了 `content`（前向兼容） | `- 正文`，该段标题才切成 full 版 |

`user` 轨**不设 full 路径**（决策）：与 memory/key 同款——上游正文永不返回，所以一律
摘要 + `[id]` expand 手柄。

铁律：**标题必须描述下面真有什么**。若标题说「所有项目、会话都必须遵循」（evolve 的
full 标题）而下面只有一行摘要，模型会以为正文已在上下文里，**永远不会 expand** ——
正文就静默丢了。测试里有一条不变量专门咬这件事（任何记忆段标题要么带 `expand`
提示，要么该段真有正文）。

| 字段 | 用途 |
| --- | --- |
| `tracks.<track>.entries[]` | 渲染条目；`id` 是 `memory action=expand` 的手柄 |
| `tracks.key.branch_filtered` + `branch` | 决定 KEY 段标题写不写「当前分支：main」 |
| `degraded[]` | `branch_unresolved` ⇒ KEY 段标注「未按分支过滤」（绝不再声称分支） |
| `branch` | 纪律段的「当前 git 分支：**main**」行；为 null 时该行整条不出现 |
| `tracks.<track>.mode` / `truncated` | 只进遥测（`meta.modes`），不参与渲染决策 |

分支解析**不自己做**：`--branch` 省略，由 los-memory 用 `--cwd` 的 git HEAD 解析，
取不到就自己报 `degraded:["branch_unresolved"]`。插件不解析 git ⇒ 同一事实只有一个真源。

## 渲染的段（顺序固定，同 evolve）

| # | 段 | 何时输出 |
| --- | --- | --- |
| 1 | `## 你的会话 ID（…）` + `- 你的会话 ID：xxx` | 装配上下文里有 session id |
| 2 | `## 长期记忆（摘要模式：用 memory action=expand+target=memory+id 加载某条全文）` | `memory` 轨有条目 |
| 3 | `## 用户档案（摘要模式：… target=user …）` + `- [id] 摘要` | `user` 轨有条目 |
| 4 | `## 本项目关键记忆（…当前分支：main…）` | `key` 轨有条目 **且有会话 cwd** |
| 5 | `## 记忆（…）` + 读取提示 + 分支行 + 收尾两步 + 无时间戳 | **永远输出**（fail-open 的另一半） |
| 6 | 审查占位行 | `reviewReminder:true`（默认 false，P2 只留开关） |

不变量（测试逐条钉住）：

- **空轨不输出空标题**。「没有条目」与「本快照不覆盖这条轨」不能长得一样。
- **截断只截整条**。不留半行（半个 `[id]` 是坏掉的 expand 手柄）。
- **标题与内容必须自洽**（上面那条铁律）。
- **任何文案里都没有 `{{`**；记忆正文里的 `{{x}}` 一律降级成 `{x}`（见下）。

## 配置（未知键 fail-closed 并点名，`_` 前缀是注释）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关掉 = 注册/监听都不发生，直接 render 也返回空串 |
| `mode` | `"shadow"` | `"shadow"`（只渲染+记账）或 `"inject"`（真注入）；其它值 fail-closed 并点名允许值 |
| `snapshotCommand` | `python3 -m memory_tool mem snapshot --json` | 数据源；插件自动追加 `--cwd/--max-entries/--max-chars`（`--json` 去重） |
| `losMemoryRepo` | `~/syncfolder/project/los-memory` | 命令的 cwd（`python3 -m memory_tool` 必须在仓内跑） |
| `maxEntries` | `400` | 每轨条目上限 |
| `maxChars` | `90000` | 整段正文上限（含纪律段）；**按现网尺度校准**：现网末行 77,526 字符 + ~16% 余量，接线时无需再覆盖 |
| `timeoutMs` | `3000` | 子进程超时 |
| `injectKeyTrack` | `true` | 关掉 = 不渲 KEY 轨（属配置选择，不算降级） |
| `reviewReminder` | `false` | P2 只留开关，见段 6 |

## fail-open：记忆服务坏了，上下文不能跟着消失

采集失败 ⇒ **不注入任何记忆段**，只留会话段 + 纪律段，并打**一行**原因日志
（同一原因每进程只记一次，不同原因各记一行）：

| 原因 | 触发 |
| --- | --- |
| `timeout` | 超过 `timeoutMs`（含毫秒数与 repo 路径） |
| `exit:<code>` | 退出码非 0（带 stderr 摘要；`2` 是「判不了」，同样不注入） |
| `json` | stdout 不是 JSON |
| `not_ok` | `ok:false` |
| `schema_mismatch` | `schema !== 1`（看不懂的形状不渲，避免把契约漂移渲染成错记忆） |
| `shape` | 顶层/`tracks`/`entries` 形状不对 |
| `spawn_failed` | 命令不存在（ENOENT）或 spawn 抛错 |
| `stdout_overflow` | stdout > 32 MiB |
| `command_invalid` | `snapshotCommand` 引号未闭合/为空 |

失败**不进缓存**（服务恢复即刻恢复注入）；成功进 2s TTL 缓存（同一步的重试不再付
python 启动成本，也不会让快照变成永久快照）。

## `{{` 与宿主渲染器（evolve issue #53）

宿主 `@deepseek-ai/dsh-system-prompt` 的 `interpolate()` 会把段正文里的 `{{name}}` 当
模板变量解析，**未注册变量直接 throw** ⇒ 该段渲染失败 ⇒ 每一步都起不来，而且模型
无法用工具自救（回合已经起不来）。记忆正文是模型/用户写的，`{{` 必然会出现。

三道防线（都在本仓内可验证）：

1. `sanitizeSnapshotBody`：`{{x}}` → `{x}`，裸 `{{` → `{`（只降级不展开，`{{date}}`
   在记忆里是字面事实）；
2. 注册时 `interpolate: false`（宿主 0.2.2-rc.1 支持，已核对安装包 `.d.ts` 与源码）；
3. 测试里用**真实宿主渲染器**做对照：净化后的正文渲染逐字不变，而**没净化**的
   `{{session}}` 必须 throw（负向控制，证明这条测试真的会咬）。

## spawnSync 的代价（实测）

`systemPrompt.context({ text })` 的回调是**同步**的，所以采集只能用 `spawnSync`。
实测（本机，temp DB，单次调用含 python 启动）：**167–199 ms/次**；最坏情况（服务挂住）
阻塞宿主事件循环 `timeoutMs`（默认 3s）。成功结果 2s 内复用，缓解同一步的重试。

## 与 evolve 的分节对照（对照 `~/.dsh/memories/events/injections-2026-11.jsonl`）

对照基线 = 该账本末行（`2026-11-13T13:11:37.947Z`，session `e779edb1…`，`subagent:true`）：

```
entries {memory:340, user:4, key:450}
chars   {total:77526, key:44085, memory:31556, user:1187}
modes   memory=summary  user=full  key=summary   branch=main  review=false
（全 5655 行：total chars min 26769 / median 55733 / max 78260）
```

| 段 | evolve 输出 | evolve 条目 / 字符 | 本插件 | 差异原因 |
| --- | --- | --- | --- | --- |
| 1 会话身份 | 有（名称/别名/ID） | — | **有 ID 行，无名称/别名** | P2 只 `inject:['systemPrompt']`，不声明 `sessionTitle` 依赖，也不读 `aliases.json`（不碰 `~/.dsh/memories`） |
| 2 长期记忆 | 有（摘要） | 340 条 / 31,556 字符 | **有**（同款标题与 `- [id] 摘要` 形状） | 条目数由 los-memory 快照决定；fixture 3 条 |
| 3 用户档案 | 有（full 全文） | 4 条 / 1,187 字符 | **有，但是摘要 + `[id]`（468 字符）** | 契约正文永不返回（los-memory `150e2b8` 设计），全文走 `expand`；**2026-11-14 用户拍板接受**，属已接受的语义差异，不是实现差异 |
| 4 本项目关键记忆 | 有（摘要 + 分支过滤） | 450 条 / 44,085 字符 | **有**（分支过滤交给 los-memory，`branch_unresolved` 时标注「未按分支过滤」） | 不自己解析 git，避免同一事实两个真源 |
| 5 读取提示 + 分支 + 收尾纪律 + 无时间戳 | 有 | — | **有** | 去掉 dtodo 提示（dtodo 已归 `dsh-host-tools`），收尾纪律保留「带工具调用的消息结束不了 turn」 |
| 6 审查到期提醒 | 有（到期才出现；本次 `review:false`） | 0 | **占位开关，默认关，永不声称到期** | 到期判定属 P4；不在 P2 造第二套计数器 |
| （无）待确认建议提示 | 有（`pendingSuggestions`） | 0（本次无） | **无** | 依赖 evolve 的 `SUGGESTIONS.jsonl`，P2 不读 `~/.dsh/memories` |

**体积**：fixture 尺度（3/2/3 条）渲染 **1,065 字符**；真命令 temp DB 尺度（1/1/1 条）
**779 字符**。两者都不可与现网 77,526 字符比大小——现网等量级要等 P3 把 evolve 数据
导入 `service.sqlite3` 后实测。

`maxChars` 默认已是 **90,000**（按现网尺度校准）：现网末行 77,526 字符 ⇒ 占用 **86.1%**，
余量 12,474 字符（~16%）。之前按契约给的 60,000 只够现网的 77.4%，会在 KEY 轨尾部咬人，
所以默认值上调——接线时**不需要**再显式覆盖 `maxChars`。仍保留截断兜底（只丢整条，记
`truncated`）：真到 P3 规模若超标，头一条证据应是台账里的 `truncated > 0`。

## 联调状态（已验证 / 待联调分开算）

**已验证（对着真命令跑的，`node scripts/live-check.mjs`）**

| 项 | 证据 |
| --- | --- |
| 子命令存在且接受插件追加的 flags | `mem snapshot --help` rc=0；los-memory HEAD `150e2b8`（干净树，已提交） |
| JSON 通过 `validateSnapshot`（schema=1） | live-check rc=0 |
| 真 payload 渲染成 5 段 | 1/1/1 条 → 779 字符；`segments=[session,memory,user,key,discipline]` |
| 依赖字段真实存在 | `branch="main"`、`tracks.key.branch_filtered=true`、`degraded=[]`、`entries[].id/summary` |
| 正文确实不随 payload 旅行 | `bodiesInjected={0,0,0}`（与 los-memory 设计一致） |
| 缺库时 exit 2 且不建库 | `{ok:false,error.code:"ledger_unavailable"}` → 本插件 fail-open（`exit:2`，只留纪律段） |
| 分支解析失败的真实形状 | `--cwd /tmp` ⇒ `branch=null`、`degraded=["branch_unresolved"]`、`branch_filtered=false`（渲染成「未按分支过滤」由 fixture 测试覆盖） |
| 单次调用耗时 | 167–199 ms（含 python 启动） |

**待联调（现在判不了，别当已验证）**

1. **P3 规模**：默认库 `~/.local/share/los-memory/service.sqlite3` 还不存在（evolve 数据未导入），
   所以「340/4/450 条真实规模下的字符数、耗时、`truncated`、`mode`」全部没测过。
2. **`maxChars` 是否真的够**：默认 90,000 是按现网末行（77,526 字符）校准的；P3 导入后
   若出现 `truncated > 0`，说明真实规模更大，再按台账调整（那时有证据，不靠估）。
3. **宿主内活体生效**：本插件没有装进任何 profile（P2 硬约束），所以「注册后宿主真的把这段
   当成 runtime-context 物化」没有在活宿主里验证过；`shadow` 模式下「assemble 事件真的按预期
   频率触发、`context.agent` 真的带着 session/cwd」也没有活体验证（只用 fakeCtx 模拟过）；
   `interpolate:false` 也只核对了安装包的类型与源码。
4. **shadow 台账的真实密度**：200ms/次的渲染在真实装配频率下会写多少行、采样折叠效果如何，
   要装进 profile 跑一段才知道（现在只有 2 行样本）。
5. **`~/.dsh/memories` 一侧**：本插件只写自己的台账，不写 evolve 的注入账本；两本账的
   口径对齐是 `diff-ledgers` 的事，不做双向写入。
6. **会话名称/别名**：P2 不注入，只保留 session ID（决策：要额外声明 `sessionTitle` 并读
   `aliases.json` 两个依赖，收益是可读性而非记忆正确性，P4 再说）。
7. **审阅到期判定**：不做（P4）。

## 测试

```bash
npm test                                             # node --test tests/*.test.js — 66 条
node scripts/render-fixture.mjs                      # 贴给人看的渲染（stdout=正文，stderr=统计）
node scripts/render-fixture.mjs --fixture snapshot-degraded.json --json
node scripts/live-check.mjs                          # 真命令联调（temp DB；缺工具 exit 2）
node scripts/diff-ledgers.mjs                        # 影子期对照（0 容差内 / 1 超容差 / 2 判不了）
```

### 影子期对照：`scripts/diff-ledgers.mjs`

只读脚本，把 evolve 的 `~/.dsh/memories/events/injections-YYYY-MM.jsonl` 与本插件台账
按 `sessionId` 对齐（每侧取该会话最新一行），输出「evolve 条目/字符 vs 我们」的对照表与
差异 TopN：

```
session       evolve(E/C)       ours(E/C)       Δentries  Δchars    verdict
e779edb1-079  795/77620         8/1065          99.0%     -98.6%    OVER (…)
one-sided: 326 session(s) （evolve-only 325 / ours-only 1，不计入判定）
totals: sessions evolve=326 ours=2 shared=1 … violations=1
```

- 退出码三态：**0** 两侧都读到且全在容差内 · **1** 有超容差（逐条打印）· **2** 判不了
  （某一侧文件缺失/没有可解析行）。`2` 不是通过。
- 容差（默认）：条目数 ±5%，字符数 **−20% ~ +10%**（不对称：我们是摘要 + 裁切，变小是预期的；
  变大才是异常）。
- 单侧会话（只在一侧出现）**只汇总不判红**：evolve 关掉之后新开的会话本来就没有 evolve 行，
  把它算成漂移会让这道门永远红。同理，台账每月几百个会话，逐条打印等于没输出——只列前三个。
- **影子期用法：每天跑一次**（`node scripts/diff-ledgers.mjs`，或 `--month` 回看某个月）；
  容差与 `one-sided` 口径不变。它是只读脚本，不写任何文件、不改台账。

> 现在跑必然 exit 1：evolve 侧 340/4/450 条、我们侧 0 条——因为 **P3 的 evolve 数据还没导入
> `service.sqlite3`**，我们的采集是 fail-open 的空结果。这正是这道门该说的话。

`npm test` 不碰网络、不碰 los-memory、不碰 python：失败注入全部用**可控夹具**
（`tests/fixtures/fake-snapshot.mjs` 本地假命令 + 注入的 runner 函数）。

- `tests/config.test.js` — 默认值、未知键点名、类型、`_` 注释键放行 vs 同词真键必抛。
- `tests/snapshot.test.js` — argv 契约、`--json` 去重、契约校验、**真实子进程**跑
  本地假命令（rc=2 / 坏 JSON / `ok:false` / 超时 / 大 stdout），日志去重，TTL 缓存
  过期必须重跑、失败不进缓存。
- `tests/render.test.js` — 6 段顺序、空轨不出标题、degraded 分支、`maxChars`/`maxEntries`
  截断只丢整条、标题与正文自洽（含前向兼容的 `content` 路径）、`{{x}}` 降级、
  **真实宿主渲染器对照**、subagent 文案、审查占位不声称到期、`TEXT` 字面量无 `{{`。
- `tests/plugin.test.js` — 两种模式的注册面（`shadow` **零** `systemPrompt.context` 调用、
  只挂 assemble 监听；`inject` 注册 name/order/`interpolate:false`/`ctx.effect`）、
  shadow 原样返回 assembly 且台账抛错不影响会话、失败行 `ok:false+error`、
  卸载即注销、端到端 fail-open、无 cwd 降级、`enabled:false` 完全不注册，
  `already registered` 幂等保护、**其它注册错误必须照抛**、真实台账落盘 + 字段齐全 +
  按月分文件、采样折叠、台账失败只提示一次、配置边界（未知键与非法 `mode`）。
- `tests/diff-ledgers.test.js` — JSONL 解析（坏行不毁整本）、每会话取最新行、
  容差内/条目超 5%/字符 −20% 与 +10% 双边/零值边界、单侧会话不算漂移、
  **CLI 三态退出码 0/1/2**、单侧会话不刷屏。

自证（2026-11-13 实跑，改坏实现看测试是否变红）：去掉 `sanitizeSnapshotBody` ⇒ ⑨/⑨b 红；
失败时假装成功返回空快照 ⇒ 3 条 fail-open 测试红；空轨也输出标题 ⇒ ⑧ 红；
未知配置键静默忽略 ⇒ config 2 条红；`shadow` 改成照样注册 context ⇒ 模式用例红；
台账抛错直接冒泡 ⇒ shadow 安全用例红；全部还原后 66/66 绿。

## 接线（两行，**未执行**）

```jsonc
// ① profile 的 package.json → dependencies
"dsh-memory-inject": "link:/Users/echerlos/syncfolder/project/dsplugins/dsh-memory-inject",
```
```yaml
# ② 影子期不用改任何配置（默认 shadow，只记账不注入，与 evolve 并跑安全）
#    切换时：先关 evolve 的 injectMemory，再给同一 id 加 config：
- id: dsh-memory-inject
  config: { mode: inject }   # maxChars 默认 90000 已按现网尺度校准，无需覆盖
```

⚠️ 顺序与模式：

1. **影子期（默认）**：直接装上即可，`mode` 默认 `shadow` ⇒ 不注入、只写台账；与 evolve 并跑
   安全。跑 `node scripts/diff-ledgers.mjs` 看差异。
2. **切换**：先关 evolve 的 `injectMemory`，再把本插件 `mode` 改成 `inject`。两者都用
   prompt-context 名 `memory:snapshot`；evolve 对重复注册是「告警并跳过」而不是崩，
   所以同时开着不会炸树，但模型最终看到哪一段就取决于加载顺序了。

## 观测期（2026-11-14 起 14 天，mode=inject 已上线）

**现状**：web profile 里 `dsh-memory-inject.mode = inject`、`dsh-memory-evolve.injectMemory = false`
（evolve 的 memory 工具 / skill_manage / dtodo 全部保留，只关注入面）。改法是一次配置热重放，
备份 `~/.dsh/profiles/web/cordis.patch.yml.bak-20261114-pre-inject`。**实测生效判据**：渲染台账出现
`mode: inject` 行，且宿主 system prompt 里的记忆段变成 `- [unit_…] 摘要` 形态（不再是 `[id:8hex]`）。

**为什么必须成对翻**：宿主侧同名 context（`memory:snapshot`）重复注册会抛
`"prompt context ... is already registered"`（`packages/core/system-prompt` 的 NamedEntries），
所以"同时开两段注入"这条 A/B 路线在宿主层不成立；观测期的对照靠**同一份数据、两套渲染器**
的历史台账（`diff-ledgers.mjs`）+ 当下的健康判据（`observe.mjs`）。

**用户档案轨的定稿（2026-11-14 用户拍板）**：接受「摘要 + `[id]` expand 手柄」，不补正文。
原因是 los-memory 的 payload 契约「正文不返回」（`150e2b8`），而 user 轨只有 4 条、摘要已能定位；
补正文只多 ~719 字符（占总量 0.9%），收益不抵契约分叉的代价。分节对照表里那一行的"语义差异"
因此是**已接受**的差异，不再算待办。

**定时判据（两个 launchd 作业，已登记 `.scheduler/registry.json`）**

| 作业 | 触发 | 作用 |
| --- | --- | --- |
| `com.echerlos.los-memory-import` | 每 1h | `mem import-evolve` 把 `~/.dsh/memories` 的增量灌进账本（幂等，updated 恒 0）。**没有它，注入会静默丢新记忆**：payload 由 `mem snapshot` 从账本渲染 |
| `com.echerlos.memory-inject-observe` | 每 2h | `scripts/observe-run.sh` → `observe.mjs` **10 项判据**，落账 `~/.dsh/memory-inject/observe-YYYY-MM.jsonl`，`fail` 按小时幂等推飞书（`na` 不推） |

`observe.mjs` 的判据（**三态：pass / fail / na，na 不是失败也不是通过**）：config（翻转真在配置上）/
freshness（最新渲染有多新，见下）/ **errors-hard**（不可恢复失败：exit/契约/渲染抛错）/
**errors-transient**（可恢复失败：目前只有 timeout，按"是否仍在持续"分层，见下）/ truncated（翻转后截断=0）/
bands（三轨字符区间，按行的 `budget.maxEntries` 分表）/ evolve-off（翻转后 evolve 不再产出注入行）/ currency（源条目 vs 账本 active units，
容差 150）/ inject-path（最新行 mode=inject）/ **path-probe（活体探针）**。
**观测窗口起点取"第一条 mode=inject 渲染行"**，不是 fixed 时间窗——翻转前的 `exit:2` 与一次 1,553 条整条
截断都是配置过渡期的历史工件，拿它们判"现在坏了"就是拿考古结论当体检报告。锚点未确立时
`errors-hard` / `errors-transient` / `truncated` 一律 **na**（旧实现在空窗口上判 pass，是"没有证据 ≠
证据表明没问题"的假绿）。

**判据的两次修正（2026-11-15，观测窗 D+1 实测）**

| 判据 | 旧口径 | 问题（实测） | 新口径 |
| --- | --- | --- | --- |
| `freshness` | 最新渲染 > 12h ⇒ fail | 渲染行只在**有会话装配 prompt** 时产生；本机夜间 16.3h 完全没有 web profile 会话（宿主 daemon 全程 healthy、无重启，cankey/scheduler 会话走别的 profile）⇒ **每晚稳定 2 条假 red**。假 red 的代价是真 red 没人看 | ≤ `--fresh-hours`（默认 12h）⇒ pass；空窗 ⇒ **na**（"没有流量"与"仪器坏了"在台账上不可区分）；连续静默 > `--silent-hard-hours`（默认 72h）⇒ fail（那是**观测窗失去证据**，不是断言路径坏了） |
| `path-probe`（新增） | 无 | 空窗时只剩"没有坏消息"，没有正面证据 | 当场按**线上那套配置**（含 `snapshotCommand` 的 `--summary-chars 80`、`maxChars/maxEntries/timeoutMs`）跑一次真实快照 + 同一个渲染器，**不写台账**：工具缺失（ENOENT/EACCES）⇒ na；超时/非零退出/非 JSON/契约不符/渲染空 body/整条截断 ⇒ fail。它证明「数据源 → 契约 → 渲染」活着，**不**证明宿主调用了 hook——后者只能由真实渲染行回答 |

⚠️ 探针必须走**生产同一条取数路径**（`createSnapshotReader` + 线上配置）。第一版只按 DEFAULTS 渲染，
于是用 160 字摘要跑出「key 轨截断 206 条」，而线上（`--summary-chars 80`）同一时刻是 0 截断——**仪器测了
用户走不到的路径**，正是本仓反复记的形态。

**判据的第三次修正（2026-11-18，观测窗 D+4→D+5 实测）：`errors` 拆成 hard / transient**

| 判据 | 旧口径 | 问题（实测） | 新口径 |
| --- | --- | --- | --- |
| `errors-hard` | — | 旧 `errors` 把两类失败混在一起 | 任何**不可恢复**失败（`exit:N` / 契约不符 / 渲染抛错 / `ok:false` 无 `error`）⇒ **fail**；每一行都算，>0 即红 |
| `errors-transient` | 与 hard 合并 ⇒ 任何 `ok:false` 都 fail | 一次 3s 预算的瞬时 `timeout`（宿主同分钟两个 scheduler 作业迟到 25–30 分钟补跑 + `los_memory_shadow` MCP 重连风暴把 200ms 的 `mem snapshot` 顶过 3s）让 2h 作业**连续 11 次** rc=1：11 条红记录 + 最多 11 次小时级飞书推送，而每次其余 8 项全绿、failures 都是同一行 —— 那行一滑出 24h 窗口就立刻转绿 | `timeout` 单独成项：**0 条 ⇒ pass；≥2 条 ⇒ fail**（不是单发事故，查宿主负载与 `timeoutMs` 预算）；**只有 1 条且已 >`--transient-grace-hours`（默认 6h）未复发 ⇒ na**（证据留在该行，不抬成连续红灯）；1 条但在 6h 内 ⇒ fail（可能仍在持续） |

**判据的第四次修正（2026-12-05，desktop 接入后实测）：`bands` 按渲染预算分表**

| 判据 | 旧口径 | 问题（实测） | 新口径 |
| --- | --- | --- | --- |
| `bands` | 一把尺子：memory 28–42k / key 38–56k，按 web（`maxEntries=600`）标定 | desktop profile 12-01 起用 `maxEntries=150`，与 web 共用同一份 `renders-*.jsonl`。同一批行里 31,620（150）与 84,411（600）都是**有意配置**；用 web 的区间量 150 的行 ⇒ 从 12-01 起 31 次 rc=1、尾段连续 20 次，失败项只有 `bands`（其余 5 项 pass，`path-probe` 仍以 84k 通过）——又一次"仪表把调参报成故障" | 渲染行写 `budget: {maxEntries, maxChars}`；`BAND_CALIBRATIONS` 按 `maxEntries` 分表（600 / 150 各一把），key 轨仍只判 primary scope 且用该行自己的预算。没有 `budget` 标签的旧行 ⇒ **na**（不猜）；出现没标定的预算 ⇒ **fail**（不静默通过）。**升级前的行**会一直是 na，直到对应 profile 的宿主重载后写出带标签的行 |

**判读口径（给人与定时提醒）**：`na` 不触发告警、不触发回滚；**连续多次 na 也不是"注入路径失效"**——
它是"这段时间没人用 web 宿主"。要判断注入坏了，看四样：`config`（mode 被改回 shadow）、`inject-path`
（最新行不是 inject）、`path-probe`（fail）、`errors-hard`（fail）。`errors-transient` 的单发 na **不是**
"注入坏了"，它只在 6h 内复发或累计 ≥2 条时才需要人看。真要有流量却没渲染，下一次真实会话会自己把
`freshness` 带回 pass 或把 `path-probe` 打红。

**待裁决冲突也进注入面（2026-11-14）**：`mem snapshot` 的 `conflicts{open,ids}` 非空时，纪律段多一行
「有 N 条待裁决冲突（conflict-x）：用 `mem conflicts` 看双方、`mem resolve <id> --action …` 裁决」。
理由是本仓自己的纪律——**判据必须有人消费**：写侧接入后「同一槽位两条互斥断言」只有模型自己看得见，
人不在上下文里，光有 `mem conflicts` 命令等于没人看。0 条 / 字段缺失 / 形状坏时**不渲染**（空态不能冒充
"没有冲突"），有两条负向测试钉住。

**回滚**（一次配置热重放，约 15s 生效）：`dsh-memory-inject.mode` 改回 `shadow` +
删掉 evolve 段的 `injectMemory: false` 两行；用 `observe.mjs` 复核（`config` / `inject-path` 两项应变红，
其余仍绿 = 回到了影子期，不是注入坏了；`freshness` 出现 na 属正常空窗，不作为判据）。
