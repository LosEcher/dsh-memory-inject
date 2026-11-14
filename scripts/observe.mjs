#!/usr/bin/env node
/**
 * dsh-memory-inject — 观测期判据（只读，三态退出码）。
 *
 * 背景：P4 影子期/观测期的达标判据是「差异表逐条解释 + 无『该注入没注入』」。
 * 逐条解释在 `scripts/diff-ledgers.mjs`（历史 18 个共享会话）；本脚本回答**当下这一刻
 * 是否还健康**，给定时作业用：
 *
 *   1. `config`     翻转是否真的落在配置上（inject 的 mode=inject；evolve 的 injectMemory=false）
 *   2. `freshness`  最近一次渲染有多新（仪器沉默本身就是结论）
 *   3. `errors`     窗口内是否出现 `ok:false`（子命令 exit 2 = 判不了，不是通过）
 *   4. `truncated`  窗口内是否发生整条截断（体积超标的第一条证据）
 *   5. `bands`      三轨字符是否落在实测区间：memory 28–42k / user 0.25–0.9k **每一行都判**，
 *                  key 38–56k **只对 primary scope 判**（key 按项目注入，别的项目是另一把尺子）
 *   6. `evolve-off` 观测期内 evolve 不应再产出注入行（否则等于双写两份记忆）
 *   7. `currency`   账本应被小时级导入追平（源条目数 vs 账本 active units，逐轨）
 *   8. `inject-path` 最新行 `mode` 必须是 `inject`（`shadow` 说明翻转没生效）
 *
 * 退出码：0 = 全部通过；1 = 有真实失败；2 = 判不了（输入缺失/解析失败）。
 *
 * 用法：
 *   node scripts/observe.mjs                 # 人看
 *   node scripts/observe.mjs --json          # 机读（定时作业用）
 *   node scripts/observe.mjs --window-hours 24 --fresh-hours 12
 */
import { readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HOME = homedir()
const RENDER_DIR = join(HOME, '.dsh', 'memory-inject')
const EVOLVE_DIR = join(HOME, '.dsh', 'memories', 'events')
const MEMORIES = join(HOME, '.dsh', 'memories')
const PROFILE = join(HOME, '.dsh', 'profiles', 'web', 'cordis.patch.yml')
const LEDGER = join(HOME, '.local', 'share', 'los-memory', 'service.sqlite3')
const LOS_MEMORY_REPO = join(HOME, 'syncfolder', 'project', 'los-memory')

/**
 * 实测区间（2026-11-14 基线，配置稳定后）：memory 34,696 / key 45,685 / user 468。
 *
 * ⚠️ **key 轨的区间只属于一个 scope**（2026-11-14 实测踩到）：key 是**按项目**注入的，
 * 同一个宿主上 cantool 会话的 key 轨只有 3,374 字符（32 条），dsfolder 会话是 45,788。
 * 拿"最新一行"无条件套 dsfolder 的区间，会把别的项目的正常注入判成 FAIL（假红）——
 * 而假红的代价是真红没人看。所以拆成两层：**全局轨（memory/user）每一行都该在区间内**
 * （它们不随项目变），**key 轨只对 primary scope 判**，其他 scope 的尺寸只作信息，
 * 不参与判定；primary scope 在窗口里没有行 ⇒ 这一半**判不了（na）**，不冒充通过。
 */
export const GLOBAL_BANDS = {
  memory: [28_000, 42_000],
  user: [250, 900],
}

/** key 轨区间：只对 primary scope（默认 dsfolder）成立。 */
export const KEY_BAND = [38_000, 56_000]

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
 * Pure function (no IO) so the scope rule can be tested with fixture rows:
 * global tracks are judged on the newest row; the key band is judged on the
 * newest row **of the primary scope** and reported (never failing) elsewhere.
 *
 * @param {{rows: object[], primaryCwd?: string}} input - post-flip ok rows (oldest first).
 * @returns {{verdict: 'pass'|'fail'|'na', detail: string}}
 */
export function judgeBands({ rows, primaryCwd = DEFAULT_PRIMARY_CWD } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.chars) : []
  if (list.length === 0) return { verdict: 'na', detail: '判不了：窗口内没有带 chars 的渲染行' }
  const newest = list[list.length - 1]
  const failures = []
  for (const [track, [lo, hi]] of Object.entries(GLOBAL_BANDS)) {
    const value = Number(newest.chars?.[track] ?? 0)
    if (!(value >= lo && value <= hi)) failures.push(`${track}=${value} 不在 [${lo},${hi}]`)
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
    const keyValue = Number(keyNewest.chars?.key ?? 0)
    const [lo, hi] = KEY_BAND
    if (!(keyValue >= lo && keyValue <= hi)) failures.push(`key=${keyValue} 不在 [${lo},${hi}]（scope=${keyNewest.cwd}）`)
    keyText = `key=${keyValue}@primary`
  }

  if (failures.length > 0) return { verdict: 'fail', detail: failures.join('；') }
  const others = [...new Set(list.filter((r) => !sameScope(r)).map((r) => r.cwd))]
    .filter(Boolean)
    .slice(0, 3)
  const otherText = others.length === 0 ? '' : `；其他 scope 的 key 尺寸不参与判定（${others.join(', ')}）`
  return {
    verdict: keyUnjudgeable ? 'na' : 'pass',
    detail: `memory=${newest.chars.memory} user=${newest.chars.user} ${keyText}（总 ${newest.chars.total}）${otherText}`,
  }
}
const WINDOW_HOURS = arg('window-hours', 12)
const FRESH_HOURS = arg('fresh-hours', 12)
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

/** profile patch 里 `- id: dsh-memory-inject` 那一段的 mode，与 evolve 段的 injectMemory。 */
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
  const modeMatch = injectBlock.match(/^\s*mode:\s*(\w+)\s*$/m)
  const evolveBlock = block('dsh-memory-evolve') ?? ''
  const evolvInjection = /^\s*injectMemory:\s*false\s*$/m.test(evolveBlock)
  const evolveHasKey = /^\s*injectMemory:/m.test(evolveBlock)
  return { mode: modeMatch ? modeMatch[1] : null, evolveInjectionOff: evolveHasKey && evolvInjection, evolveHasKey }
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

/** 账本 active units（只读 SQLite；WAL 库用 mode=ro 打开）。 */
function countLedgerUnits() {
  if (!existsSync(LEDGER)) return null
  const sql = `select track, count(*) from units where state='active' group by track;`
  const res = spawnSync('sqlite3', [`file:${LEDGER}?mode=ro`, sql], { encoding: 'utf8' })
  if (res.status !== 0 || !res.stdout) return null
  const out = {}
  for (const line of res.stdout.trim().split('\n')) {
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
  if (config.mode === 'inject' && config.evolveInjectionOff) {
    push('config', 'pass', `inject.mode=inject；evolve.injectMemory=false`)
  } else {
    push(
      'config',
      'fail',
      `翻转未生效：inject.mode=${config.mode ?? '未设置'}；evolve.injectMemory=${config.evolveHasKey ? (config.evolveInjectionOff ? 'false' : 'true/其它') : '未设置'}`,
    )
  }

  // 2. 新鲜度
  const ageH = (now - Date.parse(newest.ts)) / 3600_000
  push(
    'freshness',
    ageH <= FRESH_HOURS ? 'pass' : 'fail',
    `最新成功渲染 ${ageH.toFixed(1)} h 前（阈值 ${FRESH_HOURS} h）ts=${newest.ts}`,
  )

  // 观测窗口的起点 = max(窗口起点, 翻转锚点)。
  // 为什么必须从翻转起算：翻转前的行里必然混着两类**历史工件**——账本初始化前的
  // `exit:2`（ours=0/362）和 summary-chars 160→80 的过渡态（一次丢 1,553 条）。
  // 拿它们判"现在坏了"就是拿考古结论当体检报告。
  const firstInject = rows.find((r) => r.mode === 'inject' && r.ok !== false)
  const flipAt = firstInject ? Date.parse(firstInject.ts) : null
  const judged = flipAt === null ? [] : rows.filter((r) => Date.parse(r.ts) >= Math.max(windowStart, flipAt))

  // 3. 翻转后失败行
  const failed = judged.filter((r) => r.ok === false)
  push('errors', failed.length === 0 ? 'pass' : 'fail', `翻转后 ok:false ${failed.length} 行（判据窗口 ${judged.length} 行）`)

  // 4. 截断（同上：只算翻转后）
  const truncated = judged.reduce(
    (acc, r) => acc + (r.truncated?.memory ?? 0) + (r.truncated?.user ?? 0) + (r.truncated?.key ?? 0),
    0,
  )
  push('truncated', truncated === 0 ? 'pass' : 'fail', `翻转后被整条丢弃 ${truncated} 条（>0 说明体积超标，先调 maxChars 或降 summary-chars）`)

  // 5. 三轨字符区间（全局轨逐行判；key 轨只判 primary scope —— 见 GLOBAL_BANDS 的注释）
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

  const failures = checks.filter((c) => c.state === 'fail')
  const payload = {
    ok: failures.length === 0,
    verdict: failures.length === 0 ? 'pass' : 'fail',
    checkedAt: new Date().toISOString(),
    windowHours: WINDOW_HOURS,
    newestRender: { ts: newest.ts, mode: newest.mode, chars: newest.chars, entries: newest.entries },
    rows: { total: rows.length, inWindow: inWindow.length, ok: okRows.length },
    checks,
    failures: failures.map((c) => `${c.name}: ${c.detail}`),
  }
  emit(payload)
  process.exit(failures.length === 0 ? 0 : 1)
}

// 入口守卫：被 import（测试用）时**不执行** main。
// ⚠️ 比较前两边都要 realpath：macOS 上 /tmp 是 /private/tmp 的符号链接，
// 只比 pathToFileURL(argv[1]) 会让守卫永不成立——那样门禁会"一句不打印、退出 0"
// （假绿，本仓记过这个形态）。这里两个表示都试。
if (isMainModule()) main()
