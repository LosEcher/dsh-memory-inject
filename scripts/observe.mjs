#!/usr/bin/env node
/**
 * dsh-memory-inject — 观测期判据（只读，三态退出码）。
 *
 * 背景：P4 影子期/观测期的达标判据是「差异表逐条解释 + 无『该注入没注入』」。
 * 逐条解释在 `scripts/diff-ledgers.mjs`（历史 18 个共享会话）；本脚本回答**当下这一刻
 * 是否还健康**，给定时作业用：
 *
 *   1. `config`     翻转是否真的落在配置上（inject 的 mode=inject；evolve 的 injectMemory=false）
 *   2. `freshness`  最近一次渲染有多新。**空窗不等于坏**（见下）：≤ fresh-hours 通过；空窗判 **na**
 *                  （仅凭台账无法区分「没有流量」与「仪器坏了」）；连续静默超过
 *                  `--silent-hard-hours`（默认 72h）才判 fail —— 那是观测窗失去证据，不是"路径坏了"
 *   3. `errors-hard` 翻转后**不可恢复**的渲染失败（exit:N / 契约不符 / 渲染抛错 / 无 error 字段的
 *                  ok:false）：任何一条 ⇒ fail（锚点未确立 ⇒ **na**，不得拿空窗口冒充通过）
 *   4. `errors-transient` 翻转后可恢复的失败（目前只有 `timeout`）：锚点未确立 ⇒ na；
 *                  窗口内 ≥2 条 ⇒ fail（不是单发事故）；只有 1 条且已超过
 *                  `--transient-grace-hours`（默认 6h）未复发 ⇒ **na**（证据留在行里，不进告警）
 *   5. `truncated`  翻转后是否发生整条截断（体积超标的第一条证据；锚点未确立 ⇒ na）
 *   6. `bands`      三轨字符是否落在**该渲染预算**的实测区间（2026-12-05：按 `maxEntries` 分表，
 *                  600 与 150 各一把尺子；无 budget 标签的旧行 ⇒ **na**，没标定的预算 ⇒ **fail**）：
 *                  memory/user 判最新行，key 只对 primary scope 判（key 按项目注入）
 *   7. `evolve-off` 观测期内 evolve 不应再产出注入行（否则等于双写两份记忆）
 *   8. `currency`   账本应被小时级导入追平（源条目数 vs 账本 active units，逐轨）
 *   9. `inject-path` 最新行 `mode` 必须是 `inject`（`shadow` 说明翻转没生效）
 *  10. `path-probe` **活体探针**：当场跑一次真实 `snapshotCommand` + 渲染（**不写台账**），证明
 *                  「数据源 → 契约 → 渲染」此刻仍然通。它是 freshness 空窗的补位判据：没有流量时，
 *                  只有它能为"注入面还活着"提供正面证据。工具缺失 ⇒ na（判不了）、契约/渲染坏 ⇒ fail。
 *
 * 为什么 freshness 不能见空窗就 red（2026-11-15 实测，观测窗 D+1 真事故）：
 *   渲染行只在**有会话装配 prompt** 时产生，而本机夜间 16.3h 没有任何 web profile 会话
 *   （宿主 daemon 全程 healthy、无重启，cankey/scheduler 会话走的是别的 profile）⇒ 旧判据
 *   （12h 硬阈值）每晚稳定给 2 条假 red。假 red 的代价是真 red 没人看。所以「无渲染」必须落到 na，
 *   由 path-probe 回答"路径还通吗"、由下一次真实渲染回答"注入真的发生了吗"。
 *
 * 为什么 errors 要拆成 hard / transient（2026-11-17→18 实测，观测窗 D+4/D+5）：
 *   一次 3s 预算的瞬时 `timeout`（宿主同分钟两个 scheduler 作业迟到补跑 + MCP 重连风暴顶超）
 *   让 2h 作业**连续 11 次** rc=1，而每次其余判据全绿、failures 都是同一行；那条行一滑出 24h 窗口
 *   就立刻转绿。即「单发瞬时事件 → 11 条红记录 + 最多 11 次小时级飞书推送」。判据的**证据粒度**
 *   应当保持（每行都留在台账），但**告警级别**要按"是否仍在持续"分层：单发且 >6h 未复发 ⇒ na。
 *
 * 退出码：0 = 全部通过（na 不是失败）；1 = 有真实失败；2 = 判不了（输入缺失/解析失败）。
 *
 * 用法：
 *   node scripts/observe.mjs                 # 人看
 *   node scripts/observe.mjs --json          # 机读（定时作业用）
 *   node scripts/observe.mjs --window-hours 24 --fresh-hours 12 --silent-hard-hours 72 \
 *                            --transient-grace-hours 6
 *   node scripts/observe.mjs --no-probe      # 跳活体探针（离线/沙箱用）
 */
import { readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../lib/config.js'
import { dshHome } from '../lib/ledger.js'
import { renderSnapshotBody } from '../lib/render.js'
import { createSnapshotReader, runCommandSync } from '../lib/snapshot.js'

const HOME = homedir()
// 路径一律从宿主状态根推（`DSH_HOME` 优先）：判据要么读真实宿主，要么被测试指向夹具，
// 不允许"同一份判据在不同 cwd 下读不同文件"。
const DSH = dshHome()
const RENDER_DIR = join(DSH, 'memory-inject')
const EVOLVE_DIR = join(DSH, 'memories', 'events')
const MEMORIES = join(DSH, 'memories')
const PROFILE = join(DSH, 'profiles', 'web', 'cordis.patch.yml')
// 账本不在 DSH_HOME 下（los-memory 自己的状态根），所以给一个显式覆盖点供夹具使用。
const LEDGER = process.env.LOS_MEMORY_DB || join(HOME, '.local', 'share', 'los-memory', 'service.sqlite3')

/**
 * 三轨字符区间按**渲染预算**标定（2026-12-05 修正）。
 *
 * ⚠️ **为什么不再是一把尺子**：desktop profile 自 2026-12-01 起 `maxEntries: 150`，
 * 与 web 的 `600` 共用同一份 renders-*.jsonl。31,620（150）与 84,411（600）都是
 * **有意配置**的形状；拿 web 的 28–42k 去量 150 的行，观测器从 12-01 起连续 20 次
 * rc=1 —— 又一次"仪表把调参报成故障"（同族见 README 的 freshness / path-probe 两次修正）。
 *
 * 键取 `maxEntries` 而不是 profile 名：它才是决定体积的旋钮，行里也只需要它就能选对尺子。
 * **没有 budget 标签的旧行不猜**：当前形态判不了 ⇒ na（不是 pass，也不是 fail）。
 * **出现没标定的 budget ⇒ fail**：没人标定过的预算不得静默通过。
 *
 * ⚠️ **key 轨的区间只属于一个 scope**（2026-11-14 实测踩到）：key 是**按项目**注入的，
 * 同一个宿主上 cantool 会话的 key 轨只有 3,374 字符（32 条），dsfolder 会话是 45,788。
 * 拿"最新一行"无条件套 dsfolder 的区间，会把别的项目的正常注入判成 FAIL（假红）——
 * 而假红的代价是真红没人看。所以拆成两层：**全局轨（memory/user）判最新行**，
 * **key 轨只对 primary scope 判**，其他 scope 的尺寸只作信息，不参与判定；
 * primary scope 在窗口里没有行（或最新行没有 budget）⇒ 这一半**判不了（na）**。
 */
export const BAND_CALIBRATIONS = {
  // web / 观测窗基线（2026-11-14）：memory 34,696 / key 45,685 / user 468
  600: { memory: [28_000, 42_000], user: [250, 900], key: [38_000, 56_000] },
  // desktop（2026-12-01 调到 150 后实测）：memory 15,188 / key 15,093 / user 674
  150: { memory: [13_000, 19_000], user: [250, 900], key: [13_000, 19_000] },
}

/** primary scope：key 轨基线的归属项目。可用 `--primary-cwd` 覆盖。 */
export const DEFAULT_PRIMARY_CWD = join(HOME, 'syncfolder', 'project', 'dsfolder')
/** 账本允许的落后量（小时级导入下实测创建 60–70 条/13h，远低于此阈值）。 */
const CURRENCY_TOLERANCE = 150

/** @returns {boolean} true when this file is the process entry point (realpath-safe). */
function isMainModule() {
  const entry = process.argv[1]
  if (!entry) return false
  const self = realpathSync(fileURLToPath(import.meta.url))
  for (const candidate of [entry, realpathSync(entry)]) {
    try {
      if (realpathSync(candidate) === self) return true
    } catch {
      /* entry may not exist (tests) — ignore */
    }
  }
  return false
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  if (i === -1) return fallback
  const raw = process.argv[i + 1]
  const n = Number(raw)
  return Number.isFinite(n) ? n : fallback
}

/**
 * Judge the three track character bands.
 *
 * Pure function (no IO) so the budget + scope rules can be tested with fixture
 * rows: the newest row's `budget.maxEntries` picks the calibration; rows without
 * a budget label make the current state unjudgeable (na) rather than failing on
 * a guess. The key band is judged on the newest row **of the primary scope**
 * (with that row's own budget) and reported elsewhere without failing.
 *
 * @param {{rows: object[], primaryCwd?: string}} input - post-flip ok rows (oldest first).
 * @returns {{verdict: 'pass'|'fail'|'na', detail: string}}
 */
export function judgeBands({ rows, primaryCwd = DEFAULT_PRIMARY_CWD } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.chars) : []
  if (list.length === 0) return { verdict: 'na', detail: '判不了：窗口内没有带 chars 的渲染行' }

  /** The dial that shaped a row; null on pre-upgrade rows (must not be guessed). */
  const budgetOf = (row) => {
    const value = row?.budget?.maxEntries
    return Number.isInteger(value) && value > 0 ? value : null
  }
  const newest = list[list.length - 1]
  const newestBudget = budgetOf(newest)
  const unlabeled = list.filter((row) => budgetOf(row) === null).length
  const labeled = list.length - unlabeled
  if (newestBudget === null) {
    return {
      verdict: 'na',
      detail:
        `判不了：最新渲染行没有 budget 标签（升级前的行，分不清 600/150 两把尺子）` +
        `；窗口内 ${labeled}/${list.length} 行带标签` +
        (labeled > 0 ? '，该 profile 的宿主重载后恢复判定' : ''),
    }
  }
  const calibration = BAND_CALIBRATIONS[newestBudget]
  if (calibration === undefined) {
    return {
      verdict: 'fail',
      detail: `未知 budget.maxEntries=${newestBudget}（已标定：${Object.keys(BAND_CALIBRATIONS).join(' / ')}）；没标定的预算不得静默通过`,
    }
  }

  const failures = []
  for (const track of ['memory', 'user']) {
    const [lo, hi] = calibration[track]
    const value = Number(newest.chars?.[track] ?? 0)
    if (!(value >= lo && value <= hi)) failures.push(`${track}=${value} 不在 [${lo},${hi}]（budget=${newestBudget}）`)
  }

  const sameScope = (row) => {
    const cwd = typeof row?.cwd === 'string' ? row.cwd.replace(/\/+$/, '') : ''
    const want = String(primaryCwd ?? '').replace(/\/+$/, '')
    return cwd !== '' && want !== '' && (cwd === want || cwd.startsWith(`${want}/`))
  }
  const primaryRows = list.filter(sameScope)
  let keyUnjudgeable = false
  let keyText
  if (primaryRows.length === 0) {
    keyUnjudgeable = true
    keyText = 'key 判不了（窗口内没有 primary scope 的渲染行）'
  } else {
    const keyNewest = primaryRows[primaryRows.length - 1]
    const keyBudget = budgetOf(keyNewest)
    const keyValue = Number(keyNewest.chars?.key ?? 0)
    if (keyBudget === null) {
      keyUnjudgeable = true
      keyText = 'key 判不了（最新 primary scope 行没有 budget 标签）'
    } else {
      const keyCalibration = BAND_CALIBRATIONS[keyBudget]
      if (keyCalibration === undefined) {
        failures.push(`未知 budget.maxEntries=${keyBudget}（key 轨，scope=${keyNewest.cwd}）`)
      } else {
        const [lo, hi] = keyCalibration.key
        if (!(keyValue >= lo && keyValue <= hi)) {
          failures.push(`key=${keyValue} 不在 [${lo},${hi}]（budget=${keyBudget}，scope=${keyNewest.cwd}）`)
        }
      }
      keyText = `key=${keyValue}@primary`
    }
  }

  if (failures.length > 0) return { verdict: 'fail', detail: failures.join('；') }
  const others = [...new Set(list.filter((r) => !sameScope(r)).map((r) => r.cwd))]
    .filter(Boolean)
    .slice(0, 3)
  const otherText = others.length === 0 ? '' : `；其他 scope 的 key 尺寸不参与判定（${others.join(', ')}）`
  const legacyText = unlabeled === 0 ? '' : `；跳过的无标签旧行 ${unlabeled} 条`
  return {
    verdict: keyUnjudgeable ? 'na' : 'pass',
    detail: `budget=${newestBudget} memory=${newest.chars.memory} user=${newest.chars.user} ${keyText}（总 ${newest.chars.total}）${otherText}${legacyText}`,
  }
}

/**
 * 新鲜度（纯函数，三态）。
 *
 * 判据的分层理由是实测出来的（观测窗 D+1，2026-11-15）：渲染行只在**有会话装配 prompt**
 * 时产生，而本机夜间可以有 16.3h 完全没有 web profile 会话。这时"最新渲染很旧"**不是**
 * "注入坏了"的证据——它同时兼容两种状态：没有流量 / 仪器坏了。把兼容多解的状态判成 fail
 * 就是假红（每晚 2 条），而假红会让真红没人看。
 *
 *   ≤ freshHours            → pass（有近期渲染，正向证据）
 *   ≤ hardHours（空窗）      → na（判不了；正面证据由 path-probe 给、真实注入由下一次渲染给）
 *   > hardHours             → fail（**观测窗失去注入证据**，不是断言"路径坏了"）
 *
 * @param {{ageH?: number, freshHours?: number, hardHours?: number, newestTs?: string|null}} input
 * @returns {{verdict: 'pass'|'na'|'fail', detail: string}}
 */
export function judgeFreshness({ ageH, freshHours = 12, hardHours = 72, newestTs = null } = {}) {
  const ts = newestTs === null ? '' : `ts=${newestTs}`
  if (!Number.isFinite(ageH) || ageH < 0) {
    return { verdict: 'na', detail: `判不了：没有可解析的渲染时间戳 ${ts}`.trimEnd() }
  }
  const age = `${ageH.toFixed(1)} h`
  if (ageH <= freshHours) {
    return { verdict: 'pass', detail: `最新成功渲染 ${age} 前（阈值 ${freshHours} h）${ts}`.trimEnd() }
  }
  if (ageH <= hardHours) {
    return {
      verdict: 'na',
      detail:
        `最新成功渲染 ${age} 前（>${freshHours} h 且 ≤${hardHours} h 硬上限）：无渲染空窗 —— ` +
        `仅凭台账无法区分「没有流量」与「仪器坏了」⇒ 不判通过也不判失败（路径由 path-probe 独立证）${ts}`.trimEnd(),
    }
  }
  return {
    verdict: 'fail',
    detail:
      `最新成功渲染 ${age} 前：连续静默超过硬上限 ${hardHours} h —— ` +
      `观测窗已失去注入证据（这不是"无流量"能解释的正常态；先看 path-probe 与宿主状态，再决定处置）${ts}`.trimEnd(),
  }
}

/** 单发瞬时失败的降级窗口：窗口内只有 1 次 timeout 且已超过这么久未复发 ⇒ na（不告警）。 */
export const TRANSIENT_GRACE_HOURS = 6

/** 可恢复（瞬时）失败的错误码；其余一律算不可恢复。 */
const TRANSIENT_ERRORS = new Set(['timeout'])

/**
 * 翻转后的失败 / 截断判定（纯函数，三态），**按失败是否可忽略分层**。
 *
 * ⚠️ 锚点未确立时**必须 na**。旧实现里 `judged` 退化成空数组，于是"0 行失败/0 条截断"
 * 被当成 pass —— 那是空集上的通过，属本仓反复记的假绿形态（没有证据 ≠ 证据表明没问题）。
 *
 * 分层规则（2026-11-18 用户拍板，依据 D+4/D+5 的 11 条红-1 个事件实测）：
 *   · `errors-hard`      任何不可恢复失败（exit:N / 契约 / 渲染抛错 / 没 error 字段）⇒ fail
 *   · `errors-transient` 只有 timeout：0 ⇒ pass；≥2 ⇒ fail（不是单发事故）；
 *                        1 条且距今 ≤ grace ⇒ fail（可能仍在持续）；
 *                        1 条且距今 > grace ⇒ **na**（证据保留，降级为不告警）
 * 证据不丢：所有行仍在 `renders-*.jsonl` 与台账的 checks 详情里，只是不再把单发瞬时
 * 抬成 24h 连续红灯。
 *
 * @param {{rows?: object[], flipAt?: number|null, windowStart?: number, now?: number, transientGraceHours?: number}} input
 *   rows = 渲染台账全部行；flipAt = 第一条 `mode=inject && ok!==false` 的 ts（毫秒）。
 * @returns {{errors: {state: string, detail: string}, errorsTransient: {state: string, detail: string}, truncated: {state: string, detail: string}}}
 */
export function judgeFlipChecks({
  rows,
  flipAt,
  windowStart = 0,
  now = Date.now(),
  transientGraceHours = TRANSIENT_GRACE_HOURS,
} = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r.ts === 'string') : []
  if (!Number.isFinite(flipAt)) {
    const detail = '判不了：台账里还没有 mode=inject 的成功渲染行（翻转锚点未确立）'
    return {
      errors: { state: 'na', detail },
      errorsTransient: { state: 'na', detail },
      truncated: { state: 'na', detail },
    }
  }
  const from = Math.max(Number.isFinite(windowStart) ? windowStart : 0, flipAt)
  const judged = list.filter((r) => Date.parse(r.ts) >= from)
  const failed = judged.filter((r) => r.ok === false)
  const isTransient = (row) => TRANSIENT_ERRORS.has(String(row.error ?? ''))
  const hard = failed.filter((row) => !isTransient(row))
  const transient = failed.filter(isTransient)
  const truncated = judged.reduce(
    (acc, r) => acc + (r.truncated?.memory ?? 0) + (r.truncated?.user ?? 0) + (r.truncated?.key ?? 0),
    0,
  )

  const kinds = [...new Set(hard.map((row) => String(row.error ?? '(none)')))]
  const hardDetail =
    hard.length === 0
      ? `翻转后不可恢复失败 0 行（判据窗口 ${judged.length} 行）`
      : `翻转后不可恢复失败 ${hard.length} 行：${kinds.slice(0, 3).join(', ')}（判据窗口 ${judged.length} 行）`

  let transientState = 'pass'
  let transientDetail = `翻转后瞬时失败 0 行（判据窗口 ${judged.length} 行）`
  if (transient.length >= 2) {
    transientState = 'fail'
    transientDetail =
      `翻转后瞬时可恢复失败 ${transient.length} 行（timeout）—— 不是单发事故，` +
      `先查宿主负载与 snapshot 的 timeoutMs 预算（判据窗口 ${judged.length} 行）`
  } else if (transient.length === 1) {
    const ageH = (now - Date.parse(transient[0].ts)) / 3600_000
    const grace = Number.isFinite(transientGraceHours) ? transientGraceHours : TRANSIENT_GRACE_HOURS
    if (ageH <= grace) {
      transientState = 'fail'
      transientDetail =
        `最近 1 次瞬时可恢复失败（timeout）在 ${ageH.toFixed(1)} h 前 —— 可能仍在持续，` +
        `超过 ${grace} h 未复发才降级（判据窗口 ${judged.length} 行）`
    } else {
      transientState = 'na'
      transientDetail =
        `1 次瞬时可恢复失败（timeout）发生在 ${ageH.toFixed(1)} h 前，已超过 ${grace} h 未复发 ⇒ ` +
        `判不了（单发事故：证据留在该行，不抬成连续红灯）ts=${transient[0].ts}`
    }
  }

  return {
    errors: { state: hard.length === 0 ? 'pass' : 'fail', detail: hardDetail },
    errorsTransient: { state: transientState, detail: transientDetail },
    truncated: {
      state: truncated === 0 ? 'pass' : 'fail',
      detail: `翻转后被整条丢弃 ${truncated} 条（>0 说明体积超标，先调 maxChars 或降 summary-chars）`,
    },
  }
}

/**
 * 活体探针（三态）：走**生产同一条取数路径**（`createSnapshotReader` 负责拼
 * `--cwd/--max-entries/--max-chars`、按线上 `timeoutMs` 计时、校验契约缓存），再用**同一个
 * 渲染器**渲染，**不写台账**。
 *
 * 为什么必须有它：freshness 空窗时台账里没有正面证据，只剩"没有坏消息"。探针把
 * 「数据源 → 契约 → 渲染」这条链重新跑一遍，把"注入面此刻还活着"变成有证据的断言
 * （而不是靠"最近没人报错"）。它**不**证明宿主真的调用了 hook —— 那只能由真实渲染行回答，
 * 两者互补，不能互相顶替。
 *
 * 三态口径（本仓 0/1/2 契约）：命令/工具不可用（`spawn_failed`: ENOENT/EACCES）⇒ **na**
 * （判不了，不是坏）；超时、非零退出、输出非 JSON、契约不符、渲染抛错/空 body/整条截断 ⇒
 * **fail**（真问题，且都是"线上注入也会同样坏"的形态）。
 *
 * @param {{config?: object, cwd?: string, timeoutMs?: number|null, run?: Function, now?: Function}} input
 * @returns {{verdict: 'pass'|'na'|'fail', detail: string}}
 */
export function probeRenderPath({
  config,
  cwd = DEFAULT_PRIMARY_CWD,
  timeoutMs = null,
  run = runCommandSync,
  now = Date.now,
} = {}) {
  let resolved
  try {
    resolved = config ?? resolveConfig({})
  } catch (error) {
    return { verdict: 'fail', detail: `配置不可解析：${error instanceof Error ? error.message : String(error)}` }
  }
  if (resolved.enabled === false) return { verdict: 'na', detail: '判不了：插件 enabled=false（不渲染任何东西）' }
  const effective = Number.isFinite(timeoutMs) && timeoutMs > 0 ? { ...resolved, timeoutMs } : resolved

  const started = now()
  const readSnapshot = createSnapshotReader({ config: effective, run, now, log: () => {} })
  const acquisition = readSnapshot(cwd)
  const elapsedMs = Math.max(0, now() - started)
  if (acquisition?.ok !== true) {
    const reason = String(acquisition?.reason ?? 'unknown')
    const detail = acquisition?.detail === undefined ? '' : `：${String(acquisition.detail).slice(0, 160)}`
    if (reason === 'spawn_failed') {
      return { verdict: 'na', detail: `判不了：数据源命令不可用（${reason}${detail}）` }
    }
    return { verdict: 'fail', detail: `数据源取数失败（${reason}${detail}）` }
  }

  let rendered
  try {
    rendered = renderSnapshotBody({ config: effective, snapshot: acquisition.snapshot, cwd })
  } catch (error) {
    return { verdict: 'fail', detail: `渲染抛错：${error instanceof Error ? error.message : String(error)}` }
  }
  const meta = rendered?.meta ?? {}
  const chars = meta.chars ?? {}
  const truncated =
    (meta.truncated?.memory ?? 0) + (meta.truncated?.user ?? 0) + (meta.truncated?.key ?? 0)
  const total = Number(chars.total)
  const memory = Number(chars.memory)
  if (!Number.isFinite(total) || total <= 0) {
    return { verdict: 'fail', detail: '渲染出空 body（数据源有响应，但渲染结果 0 字符）' }
  }
  if (!Number.isFinite(memory) || memory <= 0) {
    return { verdict: 'fail', detail: `渲染里 memory 轨为 0（memory 是主注入面；总 ${total} 字符却无 memory 内容）` }
  }
  if (truncated > 0) {
    return { verdict: 'fail', detail: `探针渲染发生整条截断 ${truncated} 条（体积超标，先调 maxChars 或降 summary-chars）` }
  }
  return {
    verdict: 'pass',
    detail:
      `活体路径已证：渲染 ${total} chars（memory=${chars.memory} key=${chars.key} user=${chars.user}），` +
      `${elapsedMs} ms，未写台账`,
  }
}

const WINDOW_HOURS = arg('window-hours', 12)
const FRESH_HOURS = arg('fresh-hours', 12)
const SILENT_HARD_HOURS = arg('silent-hard-hours', 72)
const TRANSIENT_HOURS = arg('transient-grace-hours', TRANSIENT_GRACE_HOURS)
const PROBE_TIMEOUT_MS = arg('probe-timeout-ms', 0) // 0 = 用线上 timeoutMs
const PROBE_ENABLED = !process.argv.includes('--no-probe')
const JSON_OUT = process.argv.includes('--json')

const unjudgeable = (reason) => {
  const out = { ok: false, verdict: 'unjudgeable', reason, checks: [] }
  emit(out)
  process.exit(2)
}

function emit(payload) {
  if (JSON_OUT) {
    console.log(JSON.stringify(payload, null, 1))
    return
  }
  console.log(`verdict=${payload.verdict}${payload.reason ? ` (${payload.reason})` : ''}`)
  for (const c of payload.checks) {
    console.log(`  ${c.state === 'pass' ? 'PASS' : c.state === 'fail' ? 'FAIL' : 'NA  '} ${c.name}: ${c.detail}`)
  }
}

/** 读一个目录下最近两个月的 jsonl（跨月边界）。 */
function readRecentJsonl(dir, prefix) {
  if (!existsSync(dir)) return null
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith('.jsonl'))
    .sort()
    .slice(-2)
  if (files.length === 0) return null
  const rows = []
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        rows.push(JSON.parse(line))
      } catch {
        // 半行/损坏行跳过：观测脚本不该因为一行坏 JSON 判成"没数据"
      }
    }
  }
  return rows
}

/**
 * 解析 profile patch 里 `- id: dsh-memory-inject` 那一段的**线上配置**，以及 evolve 段的
 * `injectMemory`。
 *
 * 为什么要整段解析而不是只读 mode：path-probe 必须按**线上那条路径**跑才有意义。只读 mode
 * 时探针会用 DEFAULTS（maxChars 90000 / 无 `--summary-chars 80`），于是它测的是"默认配置下的
 * 渲染"，而线上配置 `maxChars: 100000` + `--summary-chars 80` 才是真在注入的那套
 * —— 第一版就踩到了：探针用默认 160 字摘要渲染，报出 key 轨截断 206 条，而线上同一时刻 0 截断。
 * 这是"仪器测了用户走不到的路径"，正是本仓记过的形态。
 *
 * YAML 只支持这里出现的子集：`key: scalar`、单双引号标量、`#` 注释行不参与匹配。
 * 未知键仍交给 `resolveConfig` fail-closed 点名。
 *
 * @returns {{mode: string|null, evolvePresent: boolean, evolveInjectionOff: boolean, evolveHasKey: boolean, raw: object}|null}
 */
function readConfig() {
  if (!existsSync(PROFILE)) return null
  const lines = readFileSync(PROFILE, 'utf8').split('\n')
  const block = (id) => {
    const start = lines.findIndex((l) => l.trim() === `- id: ${id}`)
    if (start === -1) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^\s*-\s+(id|insert):/.test(lines[i])) {
        end = i
        break
      }
    }
    return lines.slice(start, end).join('\n')
  }
  const injectBlock = block('dsh-memory-inject')
  if (injectBlock === null) return null

  const scalar = (text, key) => {
    const match = text.match(new RegExp(`^\\s*${key}:\\s*(.+?)\\s*$`, 'm'))
    if (match === null) return undefined
    let value = match[1].trim()
    if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))) {
      value = value.slice(1, -1)
    }
    return value
  }
  const int = (text, key) => {
    const value = scalar(text, key)
    if (value === undefined || !/^\d+$/.test(value)) return undefined
    const parsed = Number(value)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
  }
  const bool = (text, key) => {
    const value = scalar(text, key)
    if (value === 'true') return true
    if (value === 'false') return false
    return undefined
  }

  const raw = {}
  const mode = scalar(injectBlock, 'mode')
  if (mode !== undefined) raw.mode = mode
  for (const key of ['snapshotCommand', 'losMemoryRepo']) {
    const value = scalar(injectBlock, key)
    if (value !== undefined && value.length > 0) raw[key] = value
  }
  for (const key of ['maxEntries', 'maxChars', 'timeoutMs']) {
    const value = int(injectBlock, key)
    if (value !== undefined) raw[key] = value
  }
  for (const key of ['enabled', 'injectKeyTrack', 'reviewReminder']) {
    const value = bool(injectBlock, key)
    if (value !== undefined) raw[key] = value
  }

  // After the 2026-11-29 P5 uninstall the evolve row is gone entirely. Absence is
  // the *desired* state (no second injector can exist); requiring an
  // `injectMemory: false` key that can no longer be present made this check red
  // forever.
  const evolveBlock = block('dsh-memory-evolve')
  const evolvePresent = evolveBlock !== null
  const evolveText = evolveBlock ?? ''
  const evolvInjection = /^\s*injectMemory:\s*false\s*$/m.test(evolveText)
  const evolveHasKey = /^\s*injectMemory:/m.test(evolveText)
  return {
    mode: mode ?? null,
    evolvePresent,
    evolveInjectionOff: evolveHasKey && evolvInjection,
    evolveHasKey,
    raw,
  }
}

/** 源侧条目数（与 `mem import-evolve` 同一切分口径：独占一行的 § 才算分隔符）。 */
function countSourceEntries() {
  const split = (text) => text.split(/^[ \t]*§[ \t]*$/m).filter((c) => c.trim()).length
  const read = (p) => {
    try {
      return readFileSync(p, 'utf8')
    } catch {
      return null
    }
  }
  const out = { memory: 0, user: 0, key: 0, project: 0, daily: 0 }
  const merge = read(join(MEMORIES, 'MEMORY.md'))
  if (merge !== null) out.memory = split(merge)
  const user = read(join(MEMORIES, 'USER.md'))
  if (user !== null) out.user = split(user)
  const projectsDir = join(MEMORIES, 'projects')
  const seen = new Set()
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir)) {
      const dir = join(projectsDir, entry)
      let real
      try {
        real = realpathSync(dir)
      } catch {
        real = dir
      }
      if (seen.has(real)) continue
      seen.add(real)
      const keyText = read(join(dir, 'KEY.md'))
      if (keyText !== null) out.key += split(keyText)
      const memText = read(join(dir, 'MEMORY.md'))
      if (memText !== null) out.project += split(memText)
    }
  }
  const dailyDir = join(MEMORIES, 'daily')
  if (existsSync(dailyDir)) {
    for (const entry of readdirSync(dailyDir)) {
      if (!entry.endsWith('.md')) continue
      const text = read(join(dailyDir, entry))
      if (text !== null) out.daily += split(text)
    }
  }
  return out
}

/** 账本 active units（只读查询；busy_timeout + query_only，避免瞬时写锁假红）。 */
function countLedgerUnits() {
  if (!existsSync(LEDGER)) return null
  // 不用 sqlite3 CLI 的 -readonly/-cmd：本机 3.54.0 在 Node spawn 下会把
  // SQL 误判成文件名。直接传库路径，并用 PRAGMA 同时设锁等待与 query_only。
  const sql = "PRAGMA busy_timeout=5000; PRAGMA query_only=ON; select track, count(*) from units where state='active' group by track;"
  const args = [LEDGER, sql]
  let res = spawnSync('sqlite3', args, { encoding: 'utf8' })
  // 小时级导入会短暂持有写锁；读侧即使 mode=ro 也会遇到 SQLITE_BUSY。
  // 5 s busy timeout + 两次重试，避免把一次瞬时锁判成"账本读不到"。
  for (let attempt = 0; attempt < 2 && res.status !== 0; attempt += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    res = spawnSync('sqlite3', args, { encoding: 'utf8' })
  }
  // ⚠️ 空结果是**合法状态**（全新/刚清理的账本 units=0），不是"读不到账本"：
  // 旧写法把 `!res.stdout` 也当失败，于是空账本会被判成 currency fail（假红）。
  // 判"读不到"只看退出码（表缺失/文件损坏都非 0）。
  if (res.status !== 0) return null
  const out = {}
  for (const line of String(res.stdout ?? '').trim().split('\n')) {
    if (!line) continue
    const [track, count] = line.split('|')
    if (track) out[track] = Number(count)
  }
  return out
}


function main() {
  const checks = []
  const push = (name, state, detail) => checks.push({ name, state, detail })

  const rows = readRecentJsonl(RENDER_DIR, 'renders-')
  if (!rows || rows.length === 0) {
    return unjudgeable(`渲染台账缺失或为空（${RENDER_DIR}/renders-*.jsonl）—— 仪器沉默本身即结论`)
  }
  const config = readConfig()
  if (config === null) return unjudgeable(`读不到 profile patch（${PROFILE}）`)

  const now = Date.now()
  const windowStart = now - WINDOW_HOURS * 3600_000
  const inWindow = rows.filter((r) => Date.parse(r.ts) >= windowStart)
  const okRows = rows.filter((r) => r.ok !== false)
  const newest = okRows.length > 0 ? okRows[okRows.length - 1] : null
  if (newest === null) return unjudgeable('没有任何成功的渲染行')

  // 1. 配置翻转
  const evolveOff = config.evolvePresent === false || config.evolveInjectionOff
  if (config.mode === 'inject' && evolveOff) {
    push(
      'config',
      'pass',
      config.evolvePresent === false
        ? `inject.mode=inject；evolve 已卸载（无该段，不可能双注入）`
        : `inject.mode=inject；evolve.injectMemory=false`,
    )
  } else {
    push(
      'config',
      'fail',
      `翻转未生效：inject.mode=${config.mode ?? '未设置'}；evolve.injectMemory=${config.evolvePresent === false ? 'evolve 段缺失' : (config.evolveHasKey ? (config.evolveInjectionOff ? 'false' : 'true/其它') : '未设置')}`,
    )
  }

  // 2. 新鲜度（三态：空窗 ⇒ na，见 judgeFreshness 的注释；连续静默超硬上限才 fail）
  const ageH = (now - Date.parse(newest.ts)) / 3600_000
  const freshness = judgeFreshness({
    ageH,
    freshHours: FRESH_HOURS,
    hardHours: SILENT_HARD_HOURS,
    newestTs: newest.ts,
  })
  push('freshness', freshness.verdict, freshness.detail)

  // 观测窗口的起点 = max(窗口起点, 翻转锚点)。
  // 为什么必须从翻转起算：翻转前的行里必然混着两类**历史工件**——账本初始化前的
  // `exit:2`（ours=0/362）和 summary-chars 160→80 的过渡态（一次丢 1,553 条）。
  // 拿它们判"现在坏了"就是拿考古结论当体检报告。
  const firstInject = rows.find((r) => r.mode === 'inject' && r.ok !== false)
  const flipAt = firstInject ? Date.parse(firstInject.ts) : null
  const judged = flipAt === null ? [] : rows.filter((r) => Date.parse(r.ts) >= Math.max(windowStart, flipAt))

  // 3.~5. 翻转后失败（按可恢复性分层）与整条截断（锚点未确立 ⇒ na，不拿空窗口冒充通过）
  const flipChecks = judgeFlipChecks({ rows, flipAt, windowStart, now, transientGraceHours: TRANSIENT_HOURS })
  push('errors-hard', flipChecks.errors.state, flipChecks.errors.detail)
  push('errors-transient', flipChecks.errorsTransient.state, flipChecks.errorsTransient.detail)
  push('truncated', flipChecks.truncated.state, flipChecks.truncated.detail)

  // 5. 三轨字符区间（按行自带的 budget.maxEntries 选尺子；key 轨只判 primary scope）
  const bands = judgeBands({ rows: judged, primaryCwd: arg('primary-cwd', DEFAULT_PRIMARY_CWD) })
  push('bands', bands.verdict, bands.detail)

  // 6. evolve 是否仍在注入（锚点同上：翻转生效时刻，不是窗口起点）。
  const evolveRows = readRecentJsonl(EVOLVE_DIR, 'injections-')
  const evolveAfterFlip =
    evolveRows === null || flipAt === null ? null : evolveRows.filter((r) => Date.parse(r.ts) > flipAt)
  if (evolveAfterFlip === null) {
    push('evolve-off', 'na', '判不了：缺翻转锚点（没有 mode=inject 的行）或缺 evolve 台账')
  } else {
    push(
      'evolve-off',
      evolveAfterFlip.length === 0 ? 'pass' : 'fail',
      evolveAfterFlip.length === 0
        ? `翻转（${firstInject.ts}）之后 evolve 无新注入行`
        : `翻转后 evolve 仍在注入：${evolveAfterFlip.length} 行，最新 ${evolveAfterFlip[evolveAfterFlip.length - 1].ts}`,
    )
  }

  // 7. 账本新鲜度（源条目数 vs 账本 active units）
  const source = countSourceEntries()
  const ledger = countLedgerUnits()
  if (ledger === null) {
    push('currency', 'fail', `读不到账本（${LEDGER}）`)
  } else {
    const drift = {}
    for (const track of ['memory', 'user', 'key', 'project', 'daily']) {
      drift[track] = (source[track] ?? 0) - (ledger[track] ?? 0)
    }
    const worst = Object.entries(drift).sort((a, b) => b[1] - a[1])[0]
    push(
      'currency',
      worst[1] <= CURRENCY_TOLERANCE ? 'pass' : 'fail',
      `源-账本 差值 ${Object.entries(drift).map(([k, v]) => `${k}:${v}`).join(' ')}（容差 ${CURRENCY_TOLERANCE}；超差=小时级导入没跑或被跳过）`,
    )
  }

  // 8. 注入路径真的走过
  push('inject-path', newest.mode === 'inject' ? 'pass' : 'fail', `最新行 mode=${newest.mode}（应为 inject；shadow=只渲染不注入）`)

  // 9. 活体探针：没有流量时，这是"注入面还活着"的**正面证据**（不写台账）。
  if (!PROBE_ENABLED) {
    push('path-probe', 'na', '判不了：本次带 --no-probe（离线/沙箱模式），路径未验证')
  } else {
    let probeConfig = null
    try {
      // 按**线上那套配置**探（含 snapshotCommand 的 --summary-chars 与预算），
      // 否则测到的是"默认配置的渲染"，与真实注入不是同一条路径。
      probeConfig = resolveConfig(config.raw)
    } catch (error) {
      push('path-probe', 'fail', `线上配置不可解析：${error instanceof Error ? error.message : String(error)}`)
    }
    if (probeConfig !== null) {
      const probe = probeRenderPath({ config: probeConfig, timeoutMs: PROBE_TIMEOUT_MS })
      push('path-probe', probe.verdict, probe.detail)
    }
  }

  const failures = checks.filter((c) => c.state === 'fail')
  const unjudged = checks.filter((c) => c.state === 'na')
  const payload = {
    ok: failures.length === 0,
    verdict: failures.length === 0 ? 'pass' : 'fail',
    checkedAt: new Date().toISOString(),
    windowHours: WINDOW_HOURS,
    freshHours: FRESH_HOURS,
    silentHardHours: SILENT_HARD_HOURS,
    transientGraceHours: TRANSIENT_HOURS,
    newestRender: { ts: newest.ts, mode: newest.mode, chars: newest.chars, entries: newest.entries },
    rows: { total: rows.length, inWindow: inWindow.length, ok: okRows.length },
    checks,
    failures: failures.map((c) => `${c.name}: ${c.detail}`),
    // na 单独列出：na 不是通过，但也不是失败（消费方据此判「判不了」与「坏」）。
    unjudgeable: unjudged.map((c) => `${c.name}: ${c.detail}`),
  }
  emit(payload)
  process.exit(failures.length === 0 ? 0 : 1)
}

// 入口守卫：被 import（测试用）时**不执行** main。
// ⚠️ 比较前两边都要 realpath：macOS 上 /tmp 是 /private/tmp 的符号链接，
// 只比 pathToFileURL(argv[1]) 会让守卫永不成立——那样门禁会"一句不打印、退出 0"
// （假绿，本仓记过这个形态）。这里两个表示都试。
if (isMainModule()) main()
