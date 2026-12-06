// The fetch agent: the guard that keeps it to public addresses, and the broker
// and worker talking over a real socket on localhost with a fake HttpClient
// doing the "fetching".
import { afterEach, describe, expect, it } from 'vitest'
import { FetchBroker } from '../src/agent/broker.js'
import { GuardError, assertPublicUrl, guardedFetch, isPublicAddress } from '../src/agent/guard.js'
import { runAgent } from '../src/agent/worker.js'
import { defineConfig, parseListen } from '../src/config.js'
import { HttpError } from '../src/http.js'
import { type Ctx, httpFor } from '../src/pipeline.js'
import { fakeHttp } from './helpers/fakeHttp.js'

const TOKEN = 'a-token-of-sixteen-or-more'
const quiet = { info: () => undefined, warn: () => undefined }

describe('guard', () => {
  it('knows public addresses from private ones', () => {
    for (const ip of ['8.8.8.8', '103.253.133.80', '2400:c540:80::80', '172.32.0.1', '100.128.0.1']) expect(isPublicAddress(ip), ip).toBe(true)
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.16.0.1', '172.31.255.255', '169.254.169.254', '100.76.193.69', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd7a:115c:a1e0::1', '::ffff:192.168.1.1', '64:ff9b::a00:1', 'nonsense']) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
  })

  it('refuses other schemes, private literals, names that resolve privately, and names that do not resolve', async () => {
    const dns = async (h: string): Promise<string[]> => ({ 'news.example': ['93.184.216.34'], 'router.example': ['192.168.1.1'], 'both.example': ['93.184.216.34', '10.0.0.5'] })[h] ?? []
    await assertPublicUrl('https://news.example/a', dns)
    await assertPublicUrl('http://93.184.216.34/a', dns)
    await expect(assertPublicUrl('file:///etc/passwd', dns)).rejects.toThrow(/file: URLs are not fetched/)
    await expect(assertPublicUrl('http://127.0.0.1:8080/', dns)).rejects.toThrow(/not a public address/)
    await expect(assertPublicUrl('http://[::1]/', dns)).rejects.toThrow(/not a public address/)
    await expect(assertPublicUrl('https://router.example/', dns)).rejects.toThrow(/router\.example is not a public address \(192\.168\.1\.1\)/)
    await expect(assertPublicUrl('https://both.example/', dns)).rejects.toThrow(/10\.0\.0\.5/)
    await expect(assertPublicUrl('https://gone.example/', dns)).rejects.toThrow(/does not resolve/)
  })

  it('follows redirects itself and checks every hop', async () => {
    const dns = async (h: string): Promise<string[]> => (h === 'inside.example' ? ['10.0.0.1'] : ['93.184.216.34'])
    const asked: string[] = []
    const f = guardedFetch((async (u: string, init: RequestInit) => {
      asked.push(u)
      expect(init.redirect).toBe('manual')
      if (u === 'https://a.example/old') return new Response(null, { status: 301, headers: { location: '/new' } })
      if (u === 'https://a.example/trap') return new Response(null, { status: 302, headers: { location: 'http://inside.example/admin' } })
      return new Response('hello')
    }) as typeof fetch, dns)
    const res = await f('https://a.example/old')
    expect(await res.text()).toBe('hello')
    expect(res.url).toBe('https://a.example/new')
    await expect(f('https://a.example/trap')).rejects.toThrow(GuardError)
    expect(asked).toEqual(['https://a.example/old', 'https://a.example/new', 'https://a.example/trap']) // never asked inside.example
  })
})

describe('broker and agent', () => {
  const cleanup: (() => void)[] = []
  afterEach(() => {
    for (const c of cleanup.splice(0)) c()
  })

  async function rig(routes: Parameters<typeof fakeHttp>[0], opts: { token?: string; jobTimeoutMs?: number; agentGoneMs?: number } = {}) {
    const broker = new FetchBroker({ token: TOKEN, pollWaitMs: 200, jobTimeoutMs: opts.jobTimeoutMs ?? 5000, agentGoneMs: opts.agentGoneMs ?? 60_000 })
    const port = await broker.listen('127.0.0.1', 0)
    const http = fakeHttp(routes)
    const stop = new AbortController()
    const lines: string[] = []
    const log = { info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(`warn: ${m}`) }
    const running = runAgent({ brokerUrl: `http://127.0.0.1:${port}/`, token: opts.token ?? TOKEN, http, log, signal: stop.signal, retryMs: 20 })
    cleanup.push(() => {
      stop.abort()
      broker.close()
    })
    const connected = async (): Promise<void> => {
      for (let i = 0; i < 200 && !broker.agentPresent; i++) await new Promise((r) => setTimeout(r, 10))
    }
    return { broker, http, lines, stop, running, port, connected }
  }

  it('a get on the broker is fetched by the agent: status, final URL, headers and bytes come back', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251)
    const t = await rig({
      'https://news.example/feed.xml': (o) => (o.etag === 'W/"1"' ? { status: 304 } : { body: '<rss/>', headers: { 'content-type': 'application/xml', etag: 'W/"1"', 'set-cookie': 'id=1' } }),
      'https://news.example/a?x=1': { body: '<html>é</html>', headers: { 'content-type': 'text/html; charset=utf-8' }, finalUrl: 'https://news.example/a' },
      'https://img.example/1.jpg': { body: bytes, headers: { 'content-type': 'image/jpeg' } }
    })
    await t.connected()
    const feed = await t.broker.http.get('https://news.example/feed.xml', { accept: 'application/rss+xml' })
    expect([feed.status, new TextDecoder().decode(feed.body), feed.headers.get('content-type'), feed.headers.get('etag')]).toEqual([200, '<rss/>', 'application/xml', 'W/"1"'])
    expect(feed.headers.get('set-cookie')).toBeNull() // only the headers the pipeline reads travel
    expect(t.http.calls[0]).toEqual({ url: 'https://news.example/feed.xml', opts: { accept: 'application/rss+xml' } })

    const again = await t.broker.http.get('https://news.example/feed.xml', { etag: 'W/"1"' })
    expect([again.status, again.body.length]).toEqual([304, 0])

    const page = await t.broker.http.get('https://news.example/a?x=1', { maxBytes: 1000, headers: { cookie: 'c=1' } })
    expect([page.url, new TextDecoder().decode(page.body)]).toEqual(['https://news.example/a', '<html>é</html>'])
    expect(t.http.calls[2]!.opts).toEqual({ maxBytes: 1000, headers: { cookie: 'c=1' } })

    // several at once, as the image downloader asks
    const [img, missing] = await Promise.all([t.broker.http.get('https://img.example/1.jpg'), t.broker.http.get('https://img.example/nope.jpg')])
    expect([...img.body]).toEqual([...bytes])
    expect(missing.status).toBe(404)
    expect(t.lines).toContain('https://img.example/1.jpg → 200 (68 kB)')
    expect(t.lines).toContain('https://news.example/feed.xml → 304')
    await new Promise((r) => setTimeout(r, 50)) // let the agent hear that its last result was taken
    t.stop.abort()
    expect(await t.running).toBe(5)
  })

  it("the agent's failure is the pipeline's HttpError", async () => {
    const t = await rig({})
    t.http.get = async (url) => {
      throw new HttpError('fetch failed: refused: router.example is not a public address (192.168.1.1)', url)
    }
    await t.connected()
    const e = await t.broker.http.get('https://router.example/').catch((x: unknown) => x)
    expect(e).toBeInstanceOf(HttpError)
    expect((e as HttpError).message).toBe('fetch agent: fetch failed: refused: router.example is not a public address (192.168.1.1)')
    expect((e as HttpError).url).toBe('https://router.example/')
  })

  it('with no agent a get fails at once; with one that never answers, after the job timeout', async () => {
    const broker = new FetchBroker({ token: TOKEN, jobTimeoutMs: 80 })
    cleanup.push(() => broker.close())
    const t0 = Date.now()
    await expect(broker.http.get('https://news.example/')).rejects.toThrow('no fetch agent is connected')
    expect(Date.now() - t0).toBeLessThan(50)
    const taken = broker.next(1000) // an agent takes the job and goes quiet
    const got = broker.http.get('https://news.example/slow')
    expect((await taken)?.url).toBe('https://news.example/slow')
    await expect(got).rejects.toThrow(/the fetch agent did not answer in 0s/)
    expect(broker.result((await taken)!.id, { status: 200, url: '', headers: {} }, new Uint8Array(0))).toBe(false) // too late
  })

  it('queued jobs fail together once the agent is gone', async () => {
    const broker = new FetchBroker({ token: TOKEN, jobTimeoutMs: 60_000, agentGoneMs: 30, sweepMs: 20 })
    cleanup.push(() => broker.close())
    expect(await broker.next(1)).toBeUndefined() // an agent was here a moment ago
    const a = broker.http.get('https://news.example/1')
    const b = broker.http.get('https://news.example/2')
    await expect(Promise.race([a, new Promise((_, rej) => setTimeout(() => rej(new Error('still waiting')), 2000))])).rejects.toThrow('the fetch agent went away')
    await expect(b).rejects.toThrow('the fetch agent went away')
  })

  it('refuses a wrong token, another method and another path', async () => {
    const t = await rig({}, { token: 'not-the-token-at-all' })
    const post = (path: string, token: string, method = 'POST'): Promise<number> => fetch(`http://127.0.0.1:${t.port}${path}`, { method, headers: { authorization: `Bearer ${token}` } }).then((r) => r.status)
    expect(await post('/v1/next', 'wrong-token-wrong-token')).toBe(401)
    expect(await fetch(`http://127.0.0.1:${t.port}/v1/next`, { method: 'POST' }).then((r) => r.status)).toBe(401)
    expect(await post('/v1/next', TOKEN, 'GET')).toBe(405)
    expect(await post('/v1/other', TOKEN)).toBe(404)
    expect(await post(`/v1/result/${'0'.repeat(24)}`, TOKEN)).toBe(400) // no result header
    for (let i = 0; i < 100 && !t.lines.length; i++) await new Promise((r) => setTimeout(r, 10))
    expect(t.lines[0]).toMatch(/^warn: broker http:\/\/127\.0\.0\.1:\d+: the broker refused the token; retrying$/)
    expect(t.lines.filter((l) => l.startsWith('warn')).length).toBe(1) // said once, not on every retry
  })

  it('whenPresent waits for an agent to turn up, and gives up on time or when told to', async () => {
    const broker = new FetchBroker({ token: TOKEN })
    cleanup.push(() => broker.close())
    let t0 = Date.now()
    expect(await broker.whenPresent(150)).toBe(false)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140)
    t0 = Date.now()
    expect(await broker.whenPresent(5000, () => Date.now() - t0 > 50)).toBe(false) // serve was told to stop
    expect(Date.now() - t0).toBeLessThan(1000)
    t0 = Date.now()
    setTimeout(() => void broker.next(1000), 120) // the agent finds us
    expect(await broker.whenPresent(5000)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(await broker.whenPresent(5000)).toBe(true) // already here: no wait
  })

  it('a short token is refused when the broker is made', () => {
    expect(() => new FetchBroker({ token: 'short' })).toThrow(/at least 16 characters/)
  })
})

describe('configuration', () => {
  const site = (backend?: 'fetch' | 'agent') => ({ id: 'ex', hosts: ['example.com'], feeds: [], ...(backend ? { fetch: { backend } } : {}) })

  it('parses listen addresses and validates the fetchAgent block', () => {
    expect(parseListen('100.76.193.69:8765')).toEqual({ host: '100.76.193.69', port: 8765 })
    expect(parseListen('[fd7a::1]:80')).toEqual({ host: 'fd7a::1', port: 80 })
    for (const bad of ['dev', ':80', 'dev:99999', 'http://dev:80', 'fd7a::1:80']) expect(parseListen(bad), bad).toBeUndefined()
    expect(defineConfig({ sites: [], fetchAgent: { url: 'http://dev:8765' } }).fetchAgent).toEqual({ url: 'http://dev:8765', delayMs: 5000 })
    expect(defineConfig({ sites: [] }).fetchAgent).toBeUndefined()
    expect(() => defineConfig({ sites: [], fetchAgent: { listen: 'dev' } })).toThrow(/fetchAgent\.listen must be host:port/)
    expect(() => defineConfig({ sites: [], fetchAgent: { url: 'dev:8765' } })).toThrow(/fetchAgent\.url/)
    expect(() => defineConfig({ sites: [{ ...site(), fetch: { backend: 'browser' as 'agent' } }] })).toThrow(/fetch\.backend must be 'fetch' or 'agent'/)
  })

  it("a site with backend 'agent' is fetched by the agent only when there is a broker", () => {
    const http = fakeHttp({})
    const agentHttp = fakeHttp({})
    const ctx = { http } as unknown as Ctx
    expect(httpFor(site('agent'), ctx)).toBe(http) // `run` and `fetch`, or serve without fetchAgent.listen
    ctx.agentHttp = agentHttp
    expect(httpFor(site('agent'), ctx)).toBe(agentHttp)
    expect(httpFor(site('fetch'), ctx)).toBe(http)
    expect(httpFor(site(), ctx)).toBe(http)
  })
})
