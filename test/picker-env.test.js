import assert from 'node:assert/strict'
import test from 'node:test'

import { mockWindowsPicker } from './helpers.mjs'
import { pickFolder, pickPdfFiles } from '../lib/picker.js'

/**
 * A spawn double that keeps the exact environment the dialog process was handed.
 *
 * The assertion is about the child environment, not about what PowerShell prints, so the
 * double only needs to settle the promise.
 */
function fakeSpawn(calls) {
  return {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options })
      return {
        stdout: { on(event, handler) { if (event === 'data') setImmediate(() => handler('DSH-PAPER-BEGIN\nC:\\papers\nDSH-PAPER-END\n')) } },
        stderr: { on() {} },
        on(event, handler) { if (event === 'close') setImmediate(() => handler(0, null)) },
      }
    },
  }
}

const CREDENTIAL_NAMES = ['MINERU_API_TOKEN', 'DEEPSEEK_API_KEY', 'GH_CLIENT_SECRET', 'MCP_POSTGRES_PASSWORD']
const SENTINEL = 'sentinel-value-that-must-not-travel-into-a-child'

// The host is started with the MinerU token and every other harness credential in its
// environment, and a spawned process can surface `env` through its output, its own
// diagnostics, or a spill file — so the dialog process gets the same allowlist the MinerU
// SDK bridge uses instead of the whole parent environment.
test('the dialog process is handed the environment allowlist, not the host credentials', async t => {
  mockWindowsPicker(t)
  const fixture = process.platform === 'win32' ? {} : { SYSTEMROOT: 'C:\\Windows', TEMP: 'C:\\Temp' }
  const fields = [...CREDENTIAL_NAMES, ...Object.keys(fixture)]
  const previous = new Map(fields.map(name => [name, process.env[name]]))
  Object.assign(process.env, fixture)
  CREDENTIAL_NAMES.forEach(name => { process.env[name] = SENTINEL })
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const calls = []
  const spawnImpl = fakeSpawn(calls).spawnImpl
  await pickPdfFiles({ initialDir: 'C:\\papers', cacheDir: 'C:\\cache', spawnImpl })
  const [fileCall] = calls
  const env = fileCall.options.env

  for (const name of CREDENTIAL_NAMES) {
    assert.equal(name in env, false, `${name} must not reach the dialog process`)
  }
  assert.deepEqual(Object.keys(env).filter(name => /TOKEN|SECRET|PASSWORD|_KEY[^\w]|^KEY_/.test(name)), [],
    'no credential-shaped name is handed to the child at all')
  assert.ok(!Object.values(env).includes(SENTINEL), 'no credential value is handed to the child')
  assert.ok(!JSON.stringify(env).includes(SENTINEL), 'and none reaches a derived value')

  // The allowlist still carries what PowerShell itself needs to start and to compile the
  // interop source, which is why this is a list and not an empty environment.
  assert.equal(typeof env.PATH, 'string')
  assert.ok(env.SYSTEMROOT || env.WINDIR, 'the child can locate the .NET Framework directory')
  assert.equal(typeof env.TEMP, 'string')

  // The two directories are the only values the picker adds, and they still arrive.
  assert.equal(env.DSH_PAPER_INITIAL_DIR, 'C:\\papers')
  assert.equal(env.DSH_PAPER_CACHE_DIR, 'C:\\cache')

  calls.length = 0
  await pickFolder({ spawnImpl })
  assert.equal(calls[0].options.env.DSH_PAPER_INITIAL_DIR, undefined, 'a pick with no directory sends no override')
})
