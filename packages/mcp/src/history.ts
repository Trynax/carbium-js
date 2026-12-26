import { randomUUID } from 'node:crypto'
import type { CarbiumDca, DcaHistory } from '@carbium/sdk'
import { clean, dataResult, Redactor, RESULT_MAX_CHARS } from './guard.ts'

const PREFIX = 'mcp-dca-history:'
const TTL = 10 * 60_000
const MAX_PAGES = 32
const MAX_CHARS = 4_000_000
const RESTART = 'History cursor is unknown, expired or belongs to another owner. Restart history without after on this server.'

interface Page {
  id: string
  owner: string
  data: DcaHistory
  /** The API cursor stays opaque and is never rewritten by the output guard. */
  upstreamNext: string | null
  offsets: Set<number>
  expires: number
  chars: number
  following?: string
  loading?: Promise<Page>
}

/** MCP history continuations drain a retained API page before using its next cursor. Refetching a page and skipping
 * an offset would lose records when new history arrives, so cursors refer to this server's bounded, expiring cache. */
export class DcaHistoryPages {
  readonly #pages = new Map<string, Page>()
  readonly #dca: CarbiumDca
  readonly #redactor: Redactor

  constructor(dca: CarbiumDca, redactor: Redactor) {
    this.#dca = dca
    this.#redactor = redactor
  }

  async history(owner: string, after?: string): Promise<DcaHistory> {
    for (const [id, page] of this.#pages) if (page.expires <= Date.now()) this.#pages.delete(id)
    let page: Page
    let offset = 0
    if (after === undefined) {
      page = await this.#load(owner)
    } else {
      const match = /^mcp-dca-history:([\da-f-]{36}):(\d{1,3})$/.exec(after)
      const found = match && this.#pages.get(match[1]!)
      offset = Number(match?.[2])
      if (!found || found.owner !== owner || !found.offsets.has(offset)) throw new Error(RESTART)
      page = found
      page.expires = Date.now() + TTL
      if (offset === page.data.orders.length && page.upstreamNext !== null) {
        if (page.following) {
          const following = this.#pages.get(page.following)
          if (!following) throw new Error(RESTART)
          page = following
        } else {
          const previous = page
          previous.loading ??= this.#load(owner, previous.upstreamNext!).then((loaded) => {
            previous.following = loaded.id
            return loaded
          }).finally(() => { delete previous.loading })
          page = await previous.loading
        }
        offset = 0
      }
    }
    page.expires = Date.now() + TTL
    return this.#slice(page, offset)
  }

  async #load(owner: string, after?: string): Promise<Page> {
    const raw = await this.#dca.history(owner, after === undefined ? {} : { after })
    if (!Array.isArray(raw.orders) || raw.orders.length > 100 || (raw.next !== null && typeof raw.next !== 'string')) throw new Error('Invalid DCA history page')
    // Retain only guarded data. Keep the upstream cursor separately: cleaning or redacting it could change its meaning.
    const data = this.#redactor.deep(clean({ ...raw, next: null })) as DcaHistory
    const chars = JSON.stringify(data).length + (raw.next?.length ?? 0) + owner.length
    if (chars > MAX_CHARS) throw new Error('DCA history page is too large to retain safely; read it with the SDK.')
    const page: Page = { id: randomUUID(), owner, data, upstreamNext: raw.next, offsets: new Set(), expires: Date.now() + TTL, chars }
    let held = [...this.#pages.values()].reduce((sum, p) => sum + p.chars, 0)
    for (const [id, old] of this.#pages) {
      if (this.#pages.size < MAX_PAGES && held + chars <= MAX_CHARS) break
      this.#pages.delete(id)
      held -= old.chars
    }
    this.#pages.set(page.id, page)
    return page
  }

  #slice(page: Page, offset: number): DcaHistory {
    const remaining = page.data.orders.length - offset
    // Probe the unchanged guard, including its size reductions. A cursor must advance only past records that
    // both output forms actually contain. Even the wrapper and structured note count towards the response ceiling.
    for (let count = Math.min(20, remaining); count >= (remaining ? 1 : 0); count--) {
      const end = offset + count
      const next = end < page.data.orders.length || page.upstreamNext !== null ? `${PREFIX}${page.id}:${end}` : null
      const data = { ...page.data, orders: page.data.orders.slice(offset, end), next }
      const answer = dataResult(data, this.#redactor)
      const structured = answer.structuredContent as { result?: DcaHistory }
      if (structured.result?.orders.length !== count || JSON.stringify(structured).length > RESULT_MAX_CHARS) continue
      if (answer.content.some((c) => c.type === 'text' && c.text.length > RESULT_MAX_CHARS)) continue
      if (next !== null) page.offsets.add(end)
      return data
    }
    throw new Error('A DCA history record exceeds the response size limit. No records were skipped; read this page with the SDK.')
  }
}
