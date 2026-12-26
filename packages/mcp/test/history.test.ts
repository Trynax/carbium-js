import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import type { DcaHistory, DcaHistoryOrder } from '@carbium/sdk'
import { createServer, RESULT_MAX_CHARS, type ServerOptions } from '../dist/index.mjs'

const OWNER = '11111111111111111111111111111114T'
const API_NEXT = 'opaque-api-cursor-after-100'
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

function order(i: number): DcaHistoryOrder {
  return {
    address: '1'.repeat(31) + (i < 58 ? '' : B58[Math.floor(i / 58)]) + B58[i % 58],
    inMint: '11111111111111111111111111111114U', outMint: '11111111111111111111111111111114V',
    cyclesDone: 1, cyclesTotal: 1, amountPerCycle: '10000000', intervalSecs: 86400,
    cumIn: '10000000', cumOut: '20000000', minOutE6: '0',
    openedSlot: 500000000 - i * 20, openedSignature: null, openedTs: null,
    closedSlot: 500000010 - i * 20, closedSignature: null, closedTs: null,
    lastTry: null, ended: 'finished',
  }
}

function door(total: number): { orders: DcaHistoryOrder[]; seen: Array<string | null>; fetch: typeof fetch } {
  const orders = Array.from({ length: total }, (_, i) => order(i + 1))
  const seen: Array<string | null> = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'http://127.0.0.1:9')
    assert.equal(url.pathname, '/api/dca/history')
    assert.equal(url.searchParams.get('owner'), OWNER)
    assert.equal(init?.method, 'GET')
    assert.equal(new Headers(init?.headers).has('x-api-key'), false)
    const after = url.searchParams.get('after')
    assert.ok(after === null || after === API_NEXT, 'only an upstream cursor reaches the API')
    seen.push(after)
    const start = after === API_NEXT ? 100 : 0
    return Response.json({ ok: true, owner: OWNER, orders: orders.slice(start, start + 100), next: total > start + 100 ? API_NEXT : null })
  }
  return { orders, seen, fetch }
}

async function connect(options: ServerOptions): Promise<{ client: Client; close: () => Promise<void> }> {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const server = createServer({ dcaUrl: 'http://127.0.0.1:9/api/dca', docsUrls: [], ...options })
  await server.connect(b)
  const client = new Client({ name: 'history-test', version: '0' })
  await client.connect(a)
  return { client, close: async () => { await client.close(); await server.close() } }
}

async function history(client: Client, after?: string): Promise<DcaHistory> {
  const answer = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner: OWNER, ...(after ? { after } : {}) } })
  assert.notEqual(answer.isError, true, JSON.stringify(answer))
  const text = (answer.content as Array<{ type: string; text: string }>).find((c) => c.type === 'text')!.text
  const payload = JSON.parse(text.split('<carbium-data>\n')[1]!.split('\n</carbium-data>')[0]!) as { result: DcaHistory }
  const structured = answer.structuredContent as { note: string; result: DcaHistory }
  const { note: _note, ...fields } = structured
  assert.deepEqual(payload, fields, 'text and structured history, including truncation notices, must agree')
  assert.ok(text.length <= RESULT_MAX_CHARS, 'text stays inside the response ceiling')
  assert.ok(JSON.stringify(structured).length <= RESULT_MAX_CHARS, 'structured data stays inside the response ceiling')
  return structured.result
}

for (const total of [0, 20, 25, 101]) {
  test(`history: every one of ${total} orders is reachable by following next`, async (t) => {
    const mock = door(total)
    const { client, close } = await connect({ fetch: mock.fetch })
    t.after(close)
    const got: DcaHistoryOrder[] = []
    let after: string | undefined
    let pages = 0
    do {
      const page = await history(client, after)
      got.push(...page.orders)
      after = page.next ?? undefined
      assert.ok(++pages <= 10, 'the history walk terminates')
    } while (after)
    assert.equal(got.length, total, 'no record is skipped by the cursor')
    assert.deepEqual(got, mock.orders)
    assert.deepEqual(mock.seen, total > 100 ? [null, API_NEXT] : [null], 'each upstream page is read once')
  })
}

test('history: size-driven slices preserve every record and redact both output forms', async (t) => {
  const secret = 'c_serv_' + 'PLANTEDhistory00000000'
  const mock = door(25)
  for (const row of mock.orders) {
    // Angle brackets expand in the text JSON. The structured JSON alone is not a sufficient size check.
    row['extra'] = { a: '<'.repeat(1000), b: '<'.repeat(1000), c: '<'.repeat(1000) }
    row.lastTry = { detail: `before ${secret.slice(0, 12)}\u200b${secret.slice(12)} after` }
  }
  const { client, close } = await connect({ fetch: mock.fetch, apiKey: secret })
  t.after(close)
  const got: string[] = []
  let after: string | undefined
  do {
    const page = await history(client, after)
    assert.ok(page.orders.length > 0 && page.orders.length < 20, 'the size ceiling reduces the slice')
    assert.doesNotMatch(JSON.stringify(page), /PLANTEDhistory/)
    for (const row of page.orders) {
      assert.deepEqual(row.lastTry, { detail: 'before [redacted] after' })
      got.push(row.address)
    }
    assert.ok(got.length <= 25)
    after = page.next ?? undefined
  } while (after)
  assert.deepEqual(got, mock.orders.map((r) => r.address))
  assert.deepEqual(mock.seen, [null])
})

test('history: a continuation uses the retained page even if upstream history changes', async (t) => {
  const mock = door(25)
  const expected = structuredClone(mock.orders)
  const { client, close } = await connect({ fetch: mock.fetch })
  t.after(close)
  const first = await history(client)
  assert.ok(first.next)
  mock.orders.unshift(order(200))
  mock.orders.reverse()
  const rest = await history(client, first.next)
  const replay = await history(client, first.next)
  assert.deepEqual([...first.orders, ...rest.orders], expected)
  assert.deepEqual(replay, rest)
  assert.equal(rest.next, null)
  assert.deepEqual(mock.seen, [null], 'no offset is applied to a refetched page')
})

test('history: concurrent boundary retries fetch the next API page once and replay the same result', async (t) => {
  const mock = door(101)
  const { client, close } = await connect({ fetch: mock.fetch })
  t.after(close)
  let page = await history(client)
  for (let i = 0; i < 4; i++) page = await history(client, page.next!)
  assert.deepEqual(mock.seen, [null], 'the first API page is drained before advancing')
  const cursor = page.next!
  const [a, b] = await Promise.all([history(client, cursor), history(client, cursor)])
  assert.deepEqual(a, b)
  assert.deepEqual(a.orders, [mock.orders[100]])
  assert.deepEqual(await history(client, cursor), a)
  assert.deepEqual(mock.seen, [null, API_NEXT])
})

test('history: a failed next-page request leaves its continuation retryable', async (t) => {
  const mock = door(101)
  let fail = true
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).searchParams.has('after') && fail) {
      fail = false
      return Response.json({ ok: false, err: 'door_busy' }, { status: 503 })
    }
    return mock.fetch(input, init)
  }
  const { client, close } = await connect({ fetch })
  t.after(close)
  let page = await history(client)
  for (let i = 0; i < 4; i++) page = await history(client, page.next!)
  const cursor = page.next!
  const error = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner: OWNER, after: cursor } })
  assert.equal(error.isError, true)
  const retried = await history(client, cursor)
  assert.deepEqual(retried.orders, [mock.orders[100]])
  assert.equal(retried.next, null)
  assert.deepEqual(mock.seen, [null, API_NEXT])
})

test('history: invalid, foreign-owner and expired cursors fail without advancing upstream', async (t) => {
  const mock = door(25)
  const { client, close } = await connect({ fetch: mock.fetch })
  t.after(close)
  const first = await history(client)
  for (const [owner, after] of [[OWNER, 'unknown'], ['another-owner', first.next]]) {
    const answer = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner, after } })
    assert.equal(answer.isError, true)
    assert.match(JSON.stringify(answer.content), /Restart history without after/)
  }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  t.mock.timers.tick(10 * 60_000 + 1)
  const expired = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner: OWNER, after: first.next } })
  assert.equal(expired.isError, true)
  assert.match(JSON.stringify(expired.content), /Restart history without after/)
  assert.deepEqual(mock.seen, [null])
})

test('history: an evicted cursor fails explicitly instead of refetching and skipping records', async (t) => {
  const mock = door(25)
  const { client, close } = await connect({ fetch: mock.fetch })
  t.after(close)
  const first = await history(client)
  for (let i = 0; i < 32; i++) await history(client)
  const calls = mock.seen.length
  const answer = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner: OWNER, after: first.next } })
  assert.equal(answer.isError, true)
  assert.match(JSON.stringify(answer.content), /Restart history without after/)
  assert.equal(mock.seen.length, calls)
})

test('history: a single oversized record returns an error without a cursor that skips it', async (t) => {
  const mock = door(25)
  mock.orders[20]!['signature'] = 'a'.repeat(RESULT_MAX_CHARS + 1)
  const { client, close } = await connect({ fetch: mock.fetch })
  t.after(close)
  const first = await history(client)
  assert.equal(first.orders.length, 20)
  for (let i = 0; i < 2; i++) {
    const answer = await client.callTool({ name: 'carbium_dca', arguments: { action: 'history', owner: OWNER, after: first.next } })
    assert.equal(answer.isError, true)
    assert.match(JSON.stringify(answer.content), /No records were skipped/)
    assert.ok(JSON.stringify(answer).length < RESULT_MAX_CHARS)
  }
  assert.deepEqual(mock.seen, [null])
})

test('history: the upstream cursor is passed back byte for byte only after the retained orders', async (t) => {
  const upstream = 'opaque/\u200b/c_serv_' + 'PLANTEDcursor00000000?x=1&y=2'
  const seen: Array<string | null> = []
  const fetch: typeof globalThis.fetch = async (input) => {
    const after = new URL(String(input)).searchParams.get('after')
    seen.push(after)
    assert.ok(after === null || after === upstream)
    return Response.json({ ok: true, owner: OWNER, orders: after === null ? [] : [order(1)], next: after === null ? upstream : null })
  }
  const { client, close } = await connect({ fetch })
  t.after(close)
  const first = await history(client)
  assert.ok(first.next)
  assert.doesNotMatch(JSON.stringify(first), /PLANTEDcursor|opaque/)
  const rest = await history(client, first.next)
  assert.deepEqual(rest.orders, [order(1)])
  assert.equal(rest.next, null)
  assert.deepEqual(seen, [null, upstream])
})
