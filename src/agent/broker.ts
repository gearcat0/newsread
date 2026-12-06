// The serve side of the fetch agent. Some sites refuse a datacenter address
// but answer a home connection, so for those sites `serve` does not fetch: it
// puts each URL on this queue, and an agent running somewhere the site accepts
// (`newsread agent`) takes it, fetches it and posts the bytes back. The broker
// is an HttpClient, so the pipeline cannot tell the difference.
//
//   POST /v1/next          → 200 {id,url,…} | 204 (nothing within the wait)
//   POST /v1/result/<id>   x-newsread-result: base64url(JSON), body: the bytes
//
// Both need `authorization: Bearer <token>`. The agent connects out to us;
// nothing here ever connects to the agent.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { type HttpClient, type HttpRequestOptions, type HttpResponse, HttpError } from '../http.js'

export interface AgentJob extends HttpRequestOptions {
  id: string
  url: string
}

/** What the agent says about a fetch; the body travels beside it. */
export type AgentResultMeta = { status: number; url: string; headers: Record<string, string> } | { error: string }

export interface BrokerOptions {
  token: string
  /** How long a `next` call waits for a job before answering 204. */
  pollWaitMs?: number
  /** From handing a job to an agent until its result must be in. */
  jobTimeoutMs?: number
  /** With no sign of an agent for this long, there is none. */
  agentGoneMs?: number
  /** How often queued jobs are checked against a vanished agent. */
  sweepMs?: number
  /** Largest result body accepted. */
  maxResultBytes?: number
  log?: { info(m: string): void; warn(m: string): void }
}

interface Pending {
  job: AgentJob
  resolve: (r: HttpResponse) => void
  reject: (e: Error) => void
  timer?: NodeJS.Timeout
}

type Waiter = (job: AgentJob | undefined) => void

const b64url = (s: string): string => Buffer.from(s, 'utf8').toString('base64url')
const digest = (s: string): Buffer => createHash('sha256').update(s).digest()

export function encodeResultMeta(m: AgentResultMeta): string {
  return b64url(JSON.stringify(m))
}

export class FetchBroker {
  readonly #o: Required<Omit<BrokerOptions, 'log'>> & Pick<BrokerOptions, 'log'>
  readonly #queue: Pending[] = []
  readonly #inflight = new Map<string, Pending>()
  readonly #waiters = new Set<Waiter>()
  #lastSeen = -Infinity
  #connected = false
  #sweeper: NodeJS.Timeout | undefined
  #server: Server | undefined

  constructor(o: BrokerOptions) {
    if (o.token.length < 16) throw new Error('the fetch agent token must be at least 16 characters')
    this.#o = { pollWaitMs: 25_000, jobTimeoutMs: 120_000, agentGoneMs: 60_000, sweepMs: 5_000, maxResultBytes: 64 * 1024 * 1024, ...o }
  }

  /** Is an agent waiting for work, working, or seen recently? */
  get agentPresent(): boolean {
    return this.#waiters.size > 0 || this.#inflight.size > 0 || Date.now() - this.#lastSeen < this.#o.agentGoneMs
  }

  /**
   * Wait until an agent is present, at most `timeoutMs`, or until `giveUp`
   * says so. Resolves to whether one is. For the start of `serve`: an agent
   * that was connected to the last run needs a few seconds to find this one.
   */
  async whenPresent(timeoutMs: number, giveUp: () => boolean = () => false): Promise<boolean> {
    const until = Date.now() + timeoutMs
    while (!this.agentPresent && Date.now() < until && !giveUp()) await new Promise((r) => setTimeout(r, 100))
    return this.agentPresent
  }

  /** The HttpClient the pipeline uses for sites with `fetch.backend: 'agent'`. */
  readonly http: HttpClient = {
    get: (url, opts = {}) =>
      new Promise<HttpResponse>((resolve, reject) => {
        // Fail at once rather than hold a scrape tick open for a machine that is off.
        if (!this.agentPresent) return reject(new HttpError('no fetch agent is connected', url))
        const p: Pending = { job: { ...opts, id: randomBytes(12).toString('hex'), url }, resolve, reject }
        const w = this.#waiters.values().next().value
        if (w) this.#hand(p, w)
        else {
          this.#queue.push(p)
          this.#sweeper ??= setInterval(() => this.#sweep(), this.#o.sweepMs).unref()
        }
      })
  }

  #hand(p: Pending, w: Waiter): void {
    this.#waiters.delete(w)
    this.#inflight.set(p.job.id, p)
    p.timer = setTimeout(() => {
      this.#inflight.delete(p.job.id)
      p.reject(new HttpError(`the fetch agent did not answer in ${Math.round(this.#o.jobTimeoutMs / 1000)}s`, p.job.url))
    }, this.#o.jobTimeoutMs).unref()
    w(p.job)
  }

  /** Queued jobs wait as long as an agent is around; when it is gone they fail together. */
  #sweep(): void {
    if (this.#queue.length && !this.agentPresent) {
      for (const p of this.#queue.splice(0)) p.reject(new HttpError('the fetch agent went away', p.job.url))
    }
    if (!this.#queue.length && this.#sweeper) {
      clearInterval(this.#sweeper)
      this.#sweeper = undefined
    }
    if (this.#connected && !this.agentPresent) {
      this.#connected = false
      this.#o.log?.warn('fetch agent: gone')
    }
  }

  /** The next job, or undefined after `waitMs` (or when `signal` aborts: the agent hung up). */
  next(waitMs: number = this.#o.pollWaitMs, signal?: AbortSignal): Promise<AgentJob | undefined> {
    this.#lastSeen = Date.now()
    if (!this.#connected) {
      this.#connected = true
      this.#o.log?.info('fetch agent: connected')
    }
    return new Promise((resolve) => {
      const done = (job: AgentJob | undefined): void => {
        clearTimeout(timer)
        this.#waiters.delete(done)
        this.#lastSeen = Date.now()
        resolve(job)
      }
      const timer = setTimeout(() => done(undefined), waitMs)
      signal?.addEventListener('abort', () => done(undefined), { once: true })
      const p = this.#queue.shift()
      if (p) this.#hand(p, done)
      else this.#waiters.add(done)
    })
  }

  /** Settle a job. False when the id is unknown (it timed out, or was never ours). */
  result(id: string, meta: AgentResultMeta, body: Uint8Array): boolean {
    this.#lastSeen = Date.now()
    const p = this.#inflight.get(id)
    if (!p) return false
    this.#inflight.delete(id)
    clearTimeout(p.timer)
    if ('error' in meta) p.reject(new HttpError(`fetch agent: ${meta.error}`, p.job.url))
    else p.resolve({ status: meta.status, url: meta.url || p.job.url, headers: new Headers(meta.headers), body })
    return true
  }

  #authorized(req: IncomingMessage): boolean {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')
    return !!m && timingSafeEqual(digest(m[1]!), digest(this.#o.token))
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: string): void => {
      res.writeHead(status, body ? { 'content-type': 'application/json' } : {}).end(body)
    }
    if (!this.#authorized(req)) return send(401)
    if (req.method !== 'POST') return send(405)
    const path = (req.url ?? '').split('?')[0]!
    if (path === '/v1/next') {
      req.resume()
      const gone = new AbortController()
      res.on('close', () => gone.abort())
      const job = await this.next(this.#o.pollWaitMs, gone.signal)
      if (!job) return send(204)
      // The agent hung up while we were choosing: the job goes back to the front.
      if (gone.signal.aborted) {
        const p = this.#inflight.get(job.id)
        if (p) {
          this.#inflight.delete(job.id)
          clearTimeout(p.timer)
          this.#queue.unshift(p)
          this.#sweeper ??= setInterval(() => this.#sweep(), this.#o.sweepMs).unref()
        }
        return
      }
      return send(200, JSON.stringify(job))
    }
    const m = /^\/v1\/result\/([0-9a-f]{24})$/.exec(path)
    if (m) {
      let meta: AgentResultMeta
      try {
        meta = JSON.parse(Buffer.from(String(req.headers['x-newsread-result'] ?? ''), 'base64url').toString('utf8')) as AgentResultMeta
        if (!meta || typeof meta !== 'object' || !('error' in meta || typeof meta.status === 'number')) throw new Error('shape')
      } catch {
        req.resume()
        return send(400)
      }
      const chunks: Buffer[] = []
      let total = 0
      for await (const c of req as AsyncIterable<Buffer>) {
        total += c.length
        if (total > this.#o.maxResultBytes) {
          this.result(m[1]!, { error: 'the result was larger than the broker accepts' }, new Uint8Array(0))
          return send(413)
        }
        chunks.push(c)
      }
      return send(this.result(m[1]!, meta, new Uint8Array(Buffer.concat(chunks))) ? 204 : 404)
    }
    req.resume()
    send(404)
  }

  /** Listen on `host:port` (port 0 picks one). Resolves to the port. */
  listen(host: string, port: number): Promise<number> {
    const server = createServer((req, res) => {
      this.#handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        res.end()
      })
    })
    // A long poll is quiet for pollWaitMs by design.
    server.requestTimeout = 0
    this.#server = server
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, host, () => {
        const a = server.address()
        resolve(typeof a === 'object' && a ? a.port : port)
      })
    })
  }

  close(): void {
    if (this.#sweeper) clearInterval(this.#sweeper)
    this.#sweeper = undefined
    for (const w of [...this.#waiters]) w(undefined)
    for (const p of this.#queue.splice(0)) p.reject(new HttpError('the fetch broker closed', p.job.url))
    for (const p of this.#inflight.values()) {
      clearTimeout(p.timer)
      p.reject(new HttpError('the fetch broker closed', p.job.url))
    }
    this.#inflight.clear()
    this.#server?.close()
    this.#server?.closeAllConnections()
  }
}
