#!/usr/bin/env node
/**
 * Render one fixture through the real renderer and print the prompt text.
 *
 * This is the "show me what the model would actually receive" tool the P2
 * acceptance asks for: stdout is the exact body the host would inject, stderr
 * carries the stats (character count, per-track entry counts, truncation) so a
 * report can paste the body verbatim and still quote numbers.
 *
 * Usage:
 *   node scripts/render-fixture.mjs
 *   node scripts/render-fixture.mjs --fixture snapshot-degraded.json
 *   node scripts/render-fixture.mjs --fixture snapshot-normal.json --max-chars 900 --review
 *   node scripts/render-fixture.mjs --json      # stats only (machine readable)
 *
 * Exit codes: 0 rendered · 1 fixture/flag error (no silent empty output).
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../lib/config.js'
import { renderSnapshotBody } from '../lib/render.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, '..', 'tests', 'fixtures')

/** Read one `--flag value` pair. */
function flag(argv, name, fallback = null) {
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) return fallback
  return value
}

const argv = process.argv.slice(2)
const fixtureName = flag(argv, 'fixture', 'snapshot-normal.json')
const asJson = argv.includes('--json')
const configOverrides = {
  maxChars: Number(flag(argv, 'max-chars', resolveConfig({}).maxChars)),
  maxEntries: Number(flag(argv, 'max-entries', resolveConfig({}).maxEntries)),
  reviewReminder: argv.includes('--review'),
}
const sessionId = flag(argv, 'session-id', 'e779edb1-0793-47a0-b2e9-8ddc4d260c70')
const cwd = flag(argv, 'cwd', '/Users/echerlos/syncfolder/project/dsfolder')
const origin = flag(argv, 'origin', null)

let snapshot
try {
  snapshot = JSON.parse(readFileSync(resolve(FIXTURES, fixtureName), 'utf8'))
} catch (error) {
  console.error(`render-fixture: 读不到 fixture "${fixtureName}"：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

const config = resolveConfig(configOverrides)
const { text, meta } = renderSnapshotBody({ config, snapshot, sessionId, cwd, origin })
const stats = {
  fixture: fixtureName,
  chars: text.length,
  lines: text.split('\n').length,
  segments: meta.segments,
  entries: meta.entries,
  truncated: meta.truncated,
  degraded: meta.degraded,
  modes: meta.modes,
  bodiesInjected: meta.bodiesInjected,
  keyTrack: meta.keyTrack,
  reviewReminder: meta.reviewReminder,
  caps: { maxEntries: config.maxEntries, maxChars: config.maxChars },
}

if (asJson) {
  console.log(JSON.stringify(stats, null, 2))
} else {
  process.stdout.write(text)
  process.stdout.write('\n')
  console.error('--- stats ---')
  console.error(JSON.stringify(stats, null, 2))
}
