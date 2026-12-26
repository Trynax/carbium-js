import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from '../dist/main.mjs'

const OLD = 'c_serv_' + 'OLDPLANTED00000000000000'
const FRESH = 'c_serv_' + 'FRESHPLANTED000000000000'
const GOOD = 'c_serv_' + 'GOODPLANTED0000000000000'
const ACCOUNT = 'c_acct_' + 'PLANTED0000000000000000'

interface SavedKey {
  value: string
  prefix: string
  keyId: number
}
interface SavedProfile {
  endpoint: string
  dashboard: string
  accountKey: { value: string; prefix: string; access: 'full' }
  writes: boolean
  serviceKeys: Record<string, SavedKey>
  defaultServiceKey?: string
}

function fixture(t: { after(fn: () => void): void }, fail?: 'rotate' | 'delete', duplicate = true) {
  const dir = mkdtempSync(join(tmpdir(), 'carbium-key-lifecycle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'credentials.json')
  const key = (value: string, keyId: number): SavedKey => ({ value, prefix: value.slice(0, 11), keyId })
  const profile: SavedProfile = {
    endpoint: 'http://127.0.0.1/rpc',
    dashboard: 'http://127.0.0.1',
    accountKey: { value: ACCOUNT, prefix: ACCOUNT.slice(0, 11), access: 'full' },
    writes: true,
    serviceKeys: { old: key(OLD, 17), ...(duplicate ? { duplicate: key(OLD, 17) } : {}), good: key(GOOD, 18) },
    defaultServiceKey: 'old',
  }
  writeFileSync(file, JSON.stringify({ version: 1, profile: 'default', profiles: { default: profile } }) + '\n', { mode: 0o600 })
  const readProfile = (): SavedProfile => (JSON.parse(readFileSync(file, 'utf8')) as { profiles: { default: SavedProfile } }).profiles.default
  const sent: Array<string | null> = []
  let invalidated = false
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.pathname === '/v1/api-key') return Response.json({ access: 'full', scopes: ['keys:write'] })
    if (url.pathname === '/v1/keys/17/rotate' && init?.method === 'POST') {
      if (fail === 'rotate') return Response.json({ error: 'refused', message: 'rotation refused' }, { status: 400 })
      invalidated = true
      return Response.json({ raw_key: FRESH, prefix: FRESH.slice(0, 11) })
    }
    if (url.pathname === '/v1/keys/17/revoke' && init?.method === 'POST') {
      invalidated = true
      return Response.json({ applied: true })
    }
    if (url.pathname === '/v1/keys/17' && init?.method === 'DELETE') {
      if (fail === 'delete') return Response.json({ error: 'refused', message: 'deletion refused' }, { status: 400 })
      invalidated = true
      return Response.json({ deleted: true })
    }
    if (url.pathname === '/rpc' && init?.method === 'POST') {
      const id = (JSON.parse(String(init.body)) as { id: number }).id
      const supplied = new Headers(init.headers).get('x-api-key')
      sent.push(supplied)
      if ((supplied === OLD && !invalidated) || supplied === GOOD || (supplied === FRESH && invalidated))
        return Response.json({ jsonrpc: '2.0', id, result: 321 })
      return Response.json(
        { jsonrpc: '2.0', id, error: { code: -32001, message: 'unknown key', data: { reason: 'UNKNOWN_KEY', retryable: false } } },
        { status: 401 },
      )
    }
    throw new Error(`unexpected mock request: ${init?.method} ${url.pathname}`)
  }
  const run = async (args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    let stdout = '',
      stderr = ''
    const code = await main([...args, '--yes', '--json'], {
      stdout: (s) => void (stdout += s),
      stderr: (s) => void (stderr += s),
      env: { CARBIUM_CONFIG_DIR: dir, CARBIUM_NO_UPDATE_NOTIFIER: '1' },
      fetch: fetchMock,
    })
    return { code, stdout, stderr }
  }
  const rpc = async (expected: string): Promise<void> => {
    const result = await run(['rpc', 'getSlot'])
    assert.equal(result.code, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout), 321)
    assert.equal(sent.at(-1), expected, 'the subsequent RPC must send the selected saved key')
  }
  return { file, readProfile, run, rpc, sent }
}

test('rotating the default key with --save-as replaces every saved alias and uses the new default for RPC', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'rotate', '17', '--save-as', 'fresh'])
  assert.equal(result.code, 0, result.stderr)
  const after = await f.run(['rpc', 'getSlot'])
  const saved = f.readProfile()
  assert.deepEqual(
    {
      code: after.code,
      sent: f.sent,
      aliases: Object.keys(saved.serviceKeys).sort(),
      value: saved.serviceKeys['fresh']?.value,
      default: saved.defaultServiceKey,
    },
    { code: 0, sent: [OLD, FRESH], aliases: ['fresh', 'good'], value: FRESH, default: 'fresh' },
  )
  assert.equal(JSON.parse(after.stdout), 321)
})

test('deleting the default key removes every saved alias and selects another key for RPC', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'delete', '17'])
  assert.equal(result.code, 0, result.stderr)
  const after = await f.run(['rpc', 'getSlot'])
  const saved = f.readProfile()
  assert.deepEqual(
    { code: after.code, sent: f.sent, aliases: Object.keys(saved.serviceKeys), default: saved.defaultServiceKey },
    { code: 0, sent: [OLD, GOOD], aliases: ['good'], default: 'good' },
  )
  assert.equal(JSON.parse(after.stdout), 321)
})

test('rotating without --save-as keeps the original name and uses its new value for RPC', async (t) => {
  const f = fixture(t, undefined, false)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'rotate', '17'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(Object.keys(f.readProfile().serviceKeys).sort(), ['good', 'old'])
  assert.equal(f.readProfile().serviceKeys['old']?.value, FRESH)
  assert.equal(f.readProfile().defaultServiceKey, 'old')
  await f.rpc(FRESH)
  assert.deepEqual(f.sent, [OLD, FRESH])
})

test('revoking the default key removes its aliases and the next RPC uses the remaining key', async (t) => {
  const f = fixture(t)
  await f.rpc(OLD)
  const result = await f.run(['keys', 'revoke', '17'])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(Object.keys(f.readProfile().serviceKeys), ['good'])
  assert.equal(f.readProfile().defaultServiceKey, undefined)
  await f.rpc(GOOD)
  assert.deepEqual(f.sent, [OLD, GOOD])
})

test('an empty rotation alias is refused before the remote key changes', async (t) => {
  const f = fixture(t)
  const before = readFileSync(f.file, 'utf8')
  const result = await f.run(['keys', 'rotate', '17', '--save-as', ''])
  assert.equal(result.code, 2, result.stderr)
  assert.match(result.stderr, /--save-as needs a nonempty name/)
  assert.equal(readFileSync(f.file, 'utf8'), before)
  await f.rpc(OLD)
  assert.deepEqual(f.sent, [OLD])
})

for (const action of ['rotate', 'delete'] as const) {
  test(`a failed ${action} API call leaves the saved profile unchanged and its old key works for RPC`, async (t) => {
    const f = fixture(t, action)
    await f.rpc(OLD)
    const before = readFileSync(f.file, 'utf8')
    const result = await f.run(['keys', action, '17', ...(action === 'rotate' ? ['--save-as', 'fresh'] : [])])
    assert.equal(result.code, 1, result.stderr)
    assert.equal(readFileSync(f.file, 'utf8'), before)
    await f.rpc(OLD)
    assert.deepEqual(f.sent, [OLD, OLD])
  })
}
