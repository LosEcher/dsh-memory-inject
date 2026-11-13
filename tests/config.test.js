/**
 * Config surface: defaults, fail-closed unknown keys (with the key named), and
 * type checks. The negative controls matter more than the happy path — a
 * silently ignored key is how `enabled:false` stops working without a trace.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULTS, resolveConfig } from '../lib/config.js'

test('默认配置：八个键齐全，且与 P2 契约一致', () => {
  const config = resolveConfig({})
  assert.equal(config.enabled, true)
  assert.equal(config.snapshotCommand, 'python3 -m memory_tool mem snapshot --json')
  assert.equal(config.maxEntries, 400)
  assert.equal(config.maxChars, 90000, '默认按现网尺度校准（现网 77,526 字符 + ~16% 余量）')
  assert.equal(config.timeoutMs, 3000)
  assert.equal(config.injectKeyTrack, true)
  assert.equal(config.reviewReminder, false)
  assert.equal(config.losMemoryRepo, join(homedir(), 'syncfolder', 'project', 'los-memory'))
})

test('未知配置键 ⇒ throw 且错误里点名该键（fail-closed）', () => {
  assert.throws(() => resolveConfig({ enable: true }), /未知配置项 "enable"/)
  assert.throws(() => resolveConfig({ maxEntries: 400, maxChar: 100 }), /未知配置项 "maxChar"/)
})

test('负向控制：`_` 前缀注释键放行，同一个词作为真键仍必须抛', () => {
  const config = resolveConfig({ _comment: '这是注释', _note: 'why', enabled: false })
  assert.equal(config.enabled, false)
  assert.equal('_comment' in config, false, '注释键不得进入 resolved config')
  assert.throws(() => resolveConfig({ comment: '这是注释' }), /未知配置项 "comment"/)
})

test('类型校验：布尔/字符串/正整数各自 fail-closed 并点名', () => {
  assert.throws(() => resolveConfig({ enabled: 'true' }), /enabled 必须是布尔值/)
  assert.throws(() => resolveConfig({ injectKeyTrack: 1 }), /injectKeyTrack 必须是布尔值/)
  assert.throws(() => resolveConfig({ reviewReminder: null }), /reviewReminder 必须是布尔值/)
  assert.throws(() => resolveConfig({ snapshotCommand: '   ' }), /snapshotCommand 必须是非空字符串/)
  assert.throws(() => resolveConfig({ maxEntries: 0 }), /maxEntries 必须是正整数/)
  assert.throws(() => resolveConfig({ maxChars: -1 }), /maxChars 必须是正整数/)
  assert.throws(() => resolveConfig({ timeoutMs: 1.5 }), /timeoutMs 必须是正整数/)
  assert.throws(() => resolveConfig({ timeoutMs: '3000' }), /timeoutMs 必须是正整数/)
})

test('losMemoryRepo：显式路径解析成绝对路径（`~` 不展开，由调用方给绝对路径）', () => {
  const config = resolveConfig({ losMemoryRepo: './rel/repo' })
  assert.equal(config.losMemoryRepo, resolve('./rel/repo'))
  assert.throws(() => resolveConfig({ losMemoryRepo: '' }), /losMemoryRepo 必须是非空字符串路径/)
})

test('非对象配置 ⇒ throw（数组/null/字符串都不是配置）', () => {
  assert.throws(() => resolveConfig([]), /配置必须是对象/)
  assert.throws(() => resolveConfig('x'), /配置必须是对象/)
  assert.throws(() => resolveConfig(null), /配置必须是对象/)
})

test('DEFAULTS 是冻结契约的单一来源：键集与 resolveConfig 输出一致', () => {
  const config = resolveConfig({})
  for (const key of Object.keys(DEFAULTS)) {
    assert.ok(key in config, `resolved config 缺少 ${key}`)
  }
  assert.deepEqual(Object.keys(config).sort(), Object.keys(DEFAULTS).sort())
})
