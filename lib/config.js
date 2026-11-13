/**
 * dsh-memory-inject — plugin configuration (fail-closed on unknown keys).
 *
 * Repo rule R-A: a silently ignored key degrades a gate without anyone
 * noticing (`enabled` misspelt as `enable` would keep injecting forever).
 * Unknown keys therefore throw and **name the offending key**; `_`-prefixed
 * keys stay allowed as comments (the convention every config file in this
 * workspace uses).
 *
 * The surface is deliberately the eight keys from the P2 contract — nothing
 * else exists yet, so nothing else may be configured.
 *
 * @module dsh-memory-inject/config
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/**
 * Config defaults (P2 contract, frozen here on purpose — see README).
 *
 *   enabled          run this plugin at all (default true)
 *   mode             'shadow' (render + ledger only, never inject — DEFAULT for
 *                    the shadow phase) | 'inject' (register the prompt context)
 *   snapshotCommand  data source, run with cwd = losMemoryRepo
 *   losMemoryRepo    repo the command runs in (default ~/syncfolder/project/los-memory)
 *   maxEntries       cap of entries rendered per track (default 400)
 *   maxChars         cap of the whole rendered body (default 90000 — calibrated
 *                    against the live evolve ledger: 77,526 chars/turn, ~16% headroom)
 *   timeoutMs        snapshot process timeout (default 3000)
 *   injectKeyTrack   render the project KEY track (default true)
 *   reviewReminder   review-due reminder switch (default false; P2 placeholder)
 */
export const DEFAULTS = {
  enabled: true,
  mode: 'shadow',
  snapshotCommand: 'python3 -m memory_tool mem snapshot --json',
  losMemoryRepo: join(homedir(), 'syncfolder', 'project', 'los-memory'),
  maxEntries: 400,
  maxChars: 90000,
  timeoutMs: 3000,
  injectKeyTrack: true,
  reviewReminder: false,
}

/** Keys that must be booleans. */
const BOOLEAN_KEYS = ['enabled', 'injectKeyTrack', 'reviewReminder']

/** Keys that must be non-empty strings. */
const STRING_KEYS = ['snapshotCommand']

/** Keys restricted to an enum; the error names the allowed values. */
const ENUM_KEYS = {
  // `shadow` is the default on purpose: the P4 shadow phase must be able to run
  // this plugin next to evolve without touching a single prompt. Flipping to
  // `inject` is an explicit, reviewable act.
  mode: ['shadow', 'inject'],
}

/** Keys that must be positive integers. */
const POSITIVE_INT_KEYS = ['maxEntries', 'maxChars', 'timeoutMs']

/**
 * Validate raw plugin config and fill defaults.
 * @param {object} [raw] - the cordis row's `config` object.
 * @returns {{enabled: boolean, snapshotCommand: string, losMemoryRepo: string, maxEntries: number, maxChars: number, timeoutMs: number, injectKeyTrack: boolean, reviewReminder: boolean}}
 *   resolved config (paths absolute).
 * @throws {Error} on a non-object config, an unknown key (the key is named),
 *   a wrongly typed value, or a path that does not resolve.
 */
export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('dsh-memory-inject: 配置必须是对象')
  }
  const config = { ...DEFAULTS }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    // `_`-prefixed keys are comments, never settings (workspace convention).
    if (key.startsWith('_')) continue
    if (!Object.hasOwn(DEFAULTS, key)) {
      throw new Error(
        `dsh-memory-inject: 未知配置项 "${key}"（允许：${Object.keys(DEFAULTS).join(', ')}）`,
      )
    }
    config[key] = value
  }
  for (const key of BOOLEAN_KEYS) {
    if (typeof config[key] !== 'boolean') {
      throw new Error(`dsh-memory-inject: ${key} 必须是布尔值（收到 ${typeof config[key]}）`)
    }
  }
  for (const key of STRING_KEYS) {
    if (typeof config[key] !== 'string' || config[key].trim().length === 0) {
      throw new Error(`dsh-memory-inject: ${key} 必须是非空字符串`)
    }
  }
  for (const [key, allowed] of Object.entries(ENUM_KEYS)) {
    if (!allowed.includes(config[key])) {
      throw new Error(`dsh-memory-inject: ${key} 必须是 ${allowed.map((value) => `"${value}"`).join(' 或 ')} 之一（收到 ${JSON.stringify(config[key])}）`)
    }
  }
  for (const key of POSITIVE_INT_KEYS) {
    const value = config[key]
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`dsh-memory-inject: ${key} 必须是正整数（收到 ${JSON.stringify(value)}）`)
    }
  }
  if (typeof config.losMemoryRepo !== 'string' || config.losMemoryRepo.trim().length === 0) {
    throw new Error('dsh-memory-inject: losMemoryRepo 必须是非空字符串路径')
  }
  // `resolve('')` would silently point at the process cwd — the exact class of
  // bug this check exists for (same trap dsh-host-tools documents).
  config.losMemoryRepo = resolve(config.losMemoryRepo)
  return config
}
