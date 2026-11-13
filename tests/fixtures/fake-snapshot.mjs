#!/usr/bin/env node
/**
 * Controllable stand-in for the real `python3 -m memory_tool mem snapshot --json`.
 *
 * Why a local script and not "a real service": failure injection must be
 * **hermetic** (no network, no los-memory checkout, no python) and must run
 * through the *real* spawn path, not a mocked return value — otherwise the
 * plugin's argv building, timeout kill, and stdout parsing never get exercised
 * (the classic "test passes, spawn path was never run" hole).
 *
 * Modes (argv):
 *   --mode normal  [--fixture <path>]  print a fixture, exit 0
 *   --mode rc2                         print nothing on stdout, exit 2
 *   --mode badjson                     print `{not json`, exit 0
 *   --mode notok                       print a fixture with ok:false, exit 0
 *   --mode timeout                     never finish (killed by the plugin's timeout)
 *   --mode echo-args                   print the received argv as JSON (argv plumbing test)
 *
 * Unknown flags (the contract flags `--json --cwd --max-entries --max-chars`
 * appended by the plugin) are ignored on purpose: the real command must accept
 * them, so the fake must tolerate them.
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

/** Read one `--flag value` pair from argv. */
function flag(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`)
  if (index < 0) return fallback
  const value = process.argv[index + 1]
  return value === undefined ? fallback : value
}

const mode = flag('mode', 'normal')
const fixtureArg = flag('fixture', 'snapshot-normal.json')
const fixturePath = resolve(HERE, fixtureArg)

switch (mode) {
  case 'normal':
  case 'notok':
    process.stdout.write(readFileSync(fixturePath, 'utf8'))
    process.exit(0)
    break
  case 'rc2':
    process.stderr.write('los-memory: mem snapshot: ledger unavailable (exit 2 = 判不了)\n')
    process.exit(2)
    break
  case 'badjson':
    process.stdout.write('{not json at all\n')
    process.exit(0)
    break
  case 'timeout':
    // Keep the event loop alive forever; the plugin's spawnSync timeout must kill it.
    setInterval(() => {}, 1000)
    break
  case 'echo-args':
    process.stdout.write(JSON.stringify({ ok: true, schema: 1, argv: process.argv.slice(2) }))
    process.exit(0)
    break
  default:
    process.stderr.write(`fake-snapshot: unknown mode "${mode}"\n`)
    process.exit(64)
}
