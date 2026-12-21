// The registry's live stream for the mocked browser tests: a real connection that stays open and
// gets its messages when the test sends them, which page.route's own answers can't do.
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Page } from '@playwright/test'

import { fixture } from './support'

type Row = (number | string | null)[]
interface Start { columns: string[]; rows: Row[]; [k: string]: unknown }
type News = Partial<{ rows: Row[]; gone: number[]; hits: object[]; behind_s: number | null; quiet_s: number | null; withheld: boolean; watching: string[] }>

export class LiveServer {
  /** the drive so far, as every new connection is sent it; from the real registry (record-fixtures.mjs) */
  start: Start = fixture<Start>('live-stack-rec')
  /** connections made so far, refused ones included */
  connections = 0
  /** answer connections with this instead of a stream */
  refuse: number | null = null

  private open = new Set<http.ServerResponse>()
  private readonly server = http.createServer((_req, res) => {
    this.connections++
    if (this.refuse) {
      res.writeHead(this.refuse, { 'Content-Type': 'application/json' }).end('{"detail": "session not found"}')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    this.open.add(res)
    res.on('close', () => this.open.delete(res))
    this.write('start', this.start)
  })

  /** connections open right now */
  get watched(): number {
    return this.open.size
  }

  /** Take over the page's live connections. */
  async attach(page: Page): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    const { port } = this.server.address() as AddressInfo
    await page.route('**/api/app/sessions/*/live', (r) => r.continue({ url: `http://127.0.0.1:${port}/live` }))
  }

  private write(event: string, data: object): void {
    for (const res of this.open) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  update(news: News): void {
    this.write('update', { rows: [], gone: [], behind_s: 4, quiet_s: 1, withheld: false, watching: [], ...news })
  }

  end(reason: 'over' | 'gone' | 'renew'): void {
    this.write('end', { reason })
    for (const res of this.open) res.end()
  }

  /** The connection breaks, as when the network goes. */
  cut(): void {
    for (const res of this.open) res.destroy()
  }

  /** A row like the newest one, `later` seconds on, with some values changed. */
  row(later: number, over: Record<string, number | string | boolean | null> = {}): Row {
    const last = this.start.rows[this.start.rows.length - 1]
    return this.start.columns.map((c, i) => (c in over ? over[c] as Row[number] : c === 's' ? (last[i] as number) + later : last[i]))
  }

  async close(): Promise<void> {
    this.cut()
    await new Promise((resolve) => this.server.close(resolve))
  }
}
