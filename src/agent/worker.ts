// `newsread agent`: the fetching half of the fetch agent. It runs on a machine
// the sites accept, asks the broker for URLs, fetches each with the ordinary
// polite HttpClient (per-host gap, caps, one retry) and posts the bytes back.
// It extracts nothing, signs nothing and keeps no state.
import { type HttpClient, HttpError } from '../http.js'
import { sleep } from '../util/limiter.js'
import { type AgentJob, type AgentResultMeta, encodeResultMeta } from './broker.js'

export interface AgentOptions {
  /** e.g. http://dev:8765 */
  brokerUrl: string
  token: string
  /** Does the fetching; give it a guarded fetch. */
  http: HttpClient
  /** Jobs in hand at once. The HttpClient still takes one host at a time. */
  concurrency?: number
  log: { info(m: string): void; warn(m: string): void }
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  /** After a failed call to the broker, wait this long (doubling to 60s). */
  retryMs?: number
}

/** Response headers worth carrying back: what the pipeline and conditional GETs read. */
const KEEP = ['content-type', 'etag', 'last-modified', 'content-language', 'retry-after']

const kb = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

async function fetchJob(http: HttpClient, job: AgentJob): Promise<{ meta: AgentResultMeta; body: Uint8Array }> {
  const { id: _id, url, ...opts } = job
  try {
    const res = await http.get(url, opts)
    const headers: Record<string, string> = {}
    for (const k of KEEP) {
      const v = res.headers.get(k)
      if (v) headers[k] = v
    }
    return { meta: { status: res.status, url: res.url, headers }, body: res.body }
  } catch (e) {
    // The broker turns this into the HttpError the pipeline would have got here.
    return { meta: { error: e instanceof HttpError && e.status ? `HTTP ${e.status}: ${e.message}` : (e as Error).message }, body: new Uint8Array(0) }
  }
}

/** Run until `signal` aborts. Resolves to the number of jobs done. */
export async function runAgent(o: AgentOptions): Promise<number> {
  const f = o.fetchImpl ?? fetch
  const base = o.brokerUrl.replace(/\/+$/, '')
  const auth = { authorization: `Bearer ${o.token}` }
  const stopped = (): boolean => !!o.signal?.aborted
  let done = 0
  let down = false

  const call = async (path: string, init: RequestInit, timeoutMs: number): Promise<Response> => {
    const signals = [AbortSignal.timeout(timeoutMs), ...(o.signal ? [o.signal] : [])]
    const res = await f(`${base}${path}`, { method: 'POST', ...init, headers: { ...auth, ...(init.headers as Record<string, string> | undefined) }, signal: AbortSignal.any(signals) })
    if (res.status === 401) throw new Error('the broker refused the token')
    return res
  }

  const one = async (): Promise<void> => {
    let wait = o.retryMs ?? 5_000
    while (!stopped()) {
      let job: AgentJob | undefined
      try {
        // The broker holds this open for up to 25s when it has nothing.
        const res = await call('/v1/next', {}, 60_000)
        if (res.status === 200) job = (await res.json()) as AgentJob
        else {
          await res.body?.cancel().catch(() => undefined)
          if (res.status !== 204) throw new Error(`the broker answered HTTP ${res.status}`)
        }
        if (down) o.log.info(`broker ${base}: back`)
        down = false
        wait = o.retryMs ?? 5_000
      } catch (e) {
        if (stopped()) return
        // Node's fetch says only "fetch failed"; the reason is in the cause.
        const why = ((e as Error).cause as Error | undefined)?.message ?? (e as Error).message
        if (!down) o.log.warn(`broker ${base}: ${why}; retrying`)
        down = true
        await sleep(wait)
        wait = Math.min(60_000, wait * 2)
        continue
      }
      if (!job) continue
      const { meta, body } = await fetchJob(o.http, job)
      o.log.info('error' in meta ? `${job.url} → ${meta.error}` : `${job.url} → ${meta.status}${meta.status === 304 ? '' : ` (${kb(body.length)})`}`)
      try {
        const res = await call(`/v1/result/${job.id}`, { body: body as BodyInit, headers: { 'x-newsread-result': encodeResultMeta(meta), 'content-type': 'application/octet-stream' } }, 120_000)
        await res.body?.cancel().catch(() => undefined)
        if (res.status === 404) o.log.warn(`${job.url}: the broker had stopped waiting for it`)
        else if (res.status !== 204) o.log.warn(`${job.url}: the broker answered HTTP ${res.status} to the result`)
        else done++
      } catch (e) {
        if (!stopped()) o.log.warn(`${job.url}: could not return the result: ${(e as Error).message}`)
      }
    }
  }

  await Promise.all(Array.from({ length: o.concurrency ?? 3 }, one))
  return done
}
