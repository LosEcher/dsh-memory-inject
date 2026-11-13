#!/usr/bin/env node
/**
 * Live contract check against the **real** `los-memory mem snapshot --json`.
 *
 * Not part of `npm test`: it needs the los-memory checkout and python, so it is
 * opt-in and **three-state** — a judge that cannot tell "the tool is missing"
 * from "the contract drifted" is how an environment problem gets recorded as a
 * product defect (repo rule: 0 pass / 1 fail / 2 判不了).
 *
 * What it proves, mechanically:
 *   1. the command exists and accepts the flags this plugin appends;
 *   2. its JSON passes `validateSnapshot` (the frozen schema=1 contract);
 *   3. the renderer accepts real output (not just fixtures) and the fields this
 *      plugin depends on are really there (`branch`, `branch_filtered`,
 *      `entries[].id/summary`, `degraded`);
 *   4. the `full`-mode-without-`content` gap is measured, not assumed.
 *
 * It never touches the real ledger: a temp DB is created with `mem init` and
 * filled through `mem add`, then dropped on exit.
 *
 * Usage: node scripts/live-check.mjs [--keep] [--json]
 * Exit:  0 verified · 1 contract violation · 2 unjudgeable (tool/command missing)
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from '../lib/config.js'
import { renderSnapshotBody } from '../lib/render.js'
import { splitCommand, validateSnapshot } from '../lib/snapshot.js'

const argv = process.argv.slice(2)
const keep = argv.includes('--keep')
const asJson = argv.includes('--json')
const config = resolveConfig({})

/** Run a shell-free command in the los-memory repo; return spawnSync result. */
function run(command) {
  const parts = splitCommand(command)
  return spawnSync(parts[0], parts.slice(1), {
    cwd: config.losMemoryRepo,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

/** Fail as unjudgeable (2) — the tool/command is missing, not the contract broken. */
function unjudgeable(reason) {
  console.error(`live-check: 判不了（${reason}）`)
  console.error(`live-check: losMemoryRepo=${config.losMemoryRepo}`)
  process.exit(2)
}

const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-inject-live-'))
const db = join(dir, 'service.sqlite3')
const cleanup = () => {
  if (!keep) rmSync(dir, { recursive: true, force: true })
}
process.on('exit', cleanup)

// 0. The command must exist at all.
const help = run('python3 -m memory_tool mem snapshot --help')
if (help.error !== undefined && help.error !== null) unjudgeable(`命令跑不起来：${help.error.code ?? help.error.message}`)
if (help.status !== 0) unjudgeable(`mem snapshot --help 退出码 ${help.status}：${(help.stderr ?? '').trim().split('\n')[0]}`)

// 1. A private ledger with one entry per track (never the real one).
const init = run(`python3 -m memory_tool mem init --db ${db} --format json`)
if (init.status !== 0) unjudgeable(`mem init 退出码 ${init.status}`)
const seeded = [
  ['memory', '--track memory --content "门禁判据不得依赖调用者 PATH，必须自己探测能力"'],
  ['user', '--track user --content "用户偏好：先自己取证据再回报"'],
  ['key', '--track key --project dsfolder --branch main --content "宿主插件只在需要重载时才重载"'],
]
for (const [track, args] of seeded) {
  const added = run(`python3 -m memory_tool mem add --db ${db} ${args} --format json`)
  if (added.status !== 0) unjudgeable(`mem add ${track} 退出码 ${added.status}：${(added.stderr ?? '').trim().split('\n')[0]}`)
}

// 2. The real snapshot, with exactly the flags the plugin appends.
const cwd = join(homedir(), 'syncfolder', 'project', 'dsfolder')
const started = Date.now()
const snap = run(`python3 -m memory_tool mem snapshot --json --db ${db} --cwd ${cwd} --max-entries ${config.maxEntries} --max-chars ${config.maxChars}`)
const elapsedMs = Date.now() - started
if (snap.status !== 0) unjudgeable(`mem snapshot 退出码 ${snap.status}：${(snap.stdout ?? '').slice(0, 200)}`)

let payload
try {
  payload = JSON.parse(snap.stdout)
} catch {
  console.error('live-check: 契约违规 —— stdout 不是 JSON')
  process.exit(1)
}
const verdict = validateSnapshot(payload)
if (verdict.ok !== true) {
  console.error(`live-check: 契约违规 —— validateSnapshot=${verdict.reason} ${verdict.detail ?? ''}`)
  process.exit(1)
}

// 3. Fields this plugin depends on must really be there.
const problems = []
if (typeof payload.branch !== 'string' && payload.branch !== null) problems.push('branch 既不是字符串也不是 null')
if (typeof payload.tracks?.key?.branch_filtered !== 'boolean') problems.push('tracks.key.branch_filtered 缺失/非布尔')
if (!Array.isArray(payload.degraded)) problems.push('degraded 不是数组')
for (const name of ['memory', 'user', 'key']) {
  for (const entry of payload.tracks?.[name]?.entries ?? []) {
    if (typeof entry.id !== 'string' || entry.id.length === 0) problems.push(`${name} 条目缺 id`)
    if (typeof entry.summary !== 'string') problems.push(`${name} 条目缺 summary`)
    if (entry.content !== undefined && typeof entry.content !== 'string') problems.push(`${name} 条目 content 非字符串`)
  }
}
if (problems.length > 0) {
  console.error(`live-check: 契约违规 —— ${[...new Set(problems)].join('；')}`)
  process.exit(1)
}

// 4. Render the REAL payload (not a fixture) and measure the content gap.
const { text, meta } = renderSnapshotBody({
  config,
  snapshot: payload,
  sessionId: 'sess-live-check',
  cwd,
})
const stats = {
  command: config.snapshotCommand,
  losMemoryRepo: config.losMemoryRepo,
  elapsedMs,
  schema: payload.schema,
  branch: payload.branch,
  projectSlug: payload.project_slug,
  modes: meta.modes,
  entries: meta.entries,
  bodiesInjected: meta.bodiesInjected,
  keyTrack: meta.keyTrack,
  segments: meta.segments,
  chars: text.length,
  degraded: meta.degraded,
}

if (asJson) {
  console.log(JSON.stringify(stats, null, 2))
} else {
  process.stdout.write(text)
  process.stdout.write('\n')
  console.error('--- live stats ---')
  console.error(JSON.stringify(stats, null, 2))
  const bodies = Object.values(meta.bodiesInjected).reduce((sum, count) => sum + count, 0)
  if (bodies === 0) {
    console.error('live-check: 契约一致 —— payload 不含正文（los-memory「正文不返回，走 expand」），全部条目按摘要 + id 渲染')
  }
}
