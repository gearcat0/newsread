// The four adapters against fakes that answer the way each client's API is
// documented to. They pin the request shapes (paths, auth, CSRF dances, the
// duplicate-is-success rules); they are not a substitute for a run against a
// real box (README → Publishing → Checking a seed box).
import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Qbittorrent } from '../src/publish/seedbox/qbittorrent.js'
import { Transmission } from '../src/publish/seedbox/transmission.js'
import { Deluge } from '../src/publish/seedbox/deluge.js'
import { Rtorrent, xmlRpcCall, xmlRpcResult } from '../src/publish/seedbox/rtorrent.js'
import { DirWebSeed, S3WebSeed, SshWebSeed, shellQuote, signV4, type SshRunner } from '../src/publish/webseed.js'
import { bodySummary, failed, type FetchLike } from '../src/publish/types.js'
import { createPublisher, refill, stage, type Publisher } from '../src/publish/index.js'
import { defineConfig } from '../src/config.js'

interface Call {
  url: string
  method: string
  headers: Record<string, string>
  body: unknown
}

type Handler = (c: Call) => Response | Promise<Response>

function fakeFetch(handler: Handler): FetchLike & { calls: Call[] } {
  const calls: Call[] = []
  const f = (async (url: string, init: RequestInit = {}) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries((init.headers as Record<string, string>) ?? {})) headers[k.toLowerCase()] = v
    const c: Call = { url, method: init.method ?? 'GET', headers, body: init.body }
    calls.push(c)
    return handler(c)
  }) as FetchLike & { calls: Call[] }
  f.calls = calls
  return f
}

const json = (v: unknown, init: ResponseInit = {}): Response => new Response(JSON.stringify(v), { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } })
const HASH = 'ab'.repeat(20)
const META = new Uint8Array([100, 101])
const opts = { name: 'article-01234567.thing', bytes: new Uint8Array([1]) }

describe('qBittorrent', () => {
  it('logs in, adds by multipart, reads progress, re-logs in after 403', async () => {
    let sid = 'one'
    let added = false
    const f = fakeFetch(async (c) => {
      if (c.url.endsWith('/api/v2/auth/login')) {
        expect(c.body).toBe('username=admin&password=pw')
        return new Response('Ok.', { headers: { 'set-cookie': `SID=${sid}; HttpOnly; path=/` } })
      }
      if (c.headers['cookie'] !== `SID=${sid}`) return new Response('Forbidden', { status: 403 })
      if (c.url.endsWith('/api/v2/torrents/add')) {
        const form = c.body as FormData
        expect(form.get('savepath')).toBe('/data/things')
        expect(form.get('torrents')).toBeInstanceOf(Blob)
        added = true
        return new Response('Ok.')
      }
      if (c.url.includes('/api/v2/torrents/info?hashes=')) return json(added ? [{ hash: HASH, progress: 0.5 }] : [])
      return new Response('nope', { status: 404 })
    })
    const q = new Qbittorrent({ name: 'qb', url: 'http://box:8080/', username: 'admin', password: 'pw', savePath: '/data/things', fetch: f })
    await q.add(META, HASH, opts)
    expect(await q.progress(HASH)).toBe(0.5)
    sid = 'two' // the session expired on the box
    expect(await q.progress(HASH)).toBe(0.5)
    expect(f.calls.filter((c) => c.url.endsWith('/auth/login'))).toHaveLength(2)
  })

  it('"Fails." is a duplicate only if the box has it', async () => {
    let has = true
    const f = fakeFetch((c) => {
      if (c.url.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=s' } })
      if (c.url.endsWith('/torrents/add')) return new Response('Fails.')
      return json(has ? [{ hash: HASH, progress: 1 }] : [])
    })
    const q = new Qbittorrent({ name: 'qb', url: 'http://box', username: 'a', password: 'b', fetch: f })
    await q.add(META, HASH, opts)
    has = false
    await expect(q.add(META, HASH, opts)).rejects.toThrow(/add refused/)
  })

  it('a wrong password is a clear error', async () => {
    const q = new Qbittorrent({ name: 'qb', url: 'http://box', username: 'a', password: 'b', fetch: fakeFetch(() => new Response('Fails.')) })
    await expect(q.progress(HASH)).rejects.toThrow(/login refused/)
  })
})

describe('Transmission', () => {
  it('does the 409 session-id dance, then adds with base64 metainfo and basic auth', async () => {
    const f = fakeFetch((c) => {
      if (c.headers['x-transmission-session-id'] !== 'tok') return new Response('', { status: 409, headers: { 'x-transmission-session-id': 'tok' } })
      expect(c.headers['authorization']).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
      const body = JSON.parse(c.body as string) as { method: string; arguments: Record<string, unknown> }
      if (body.method === 'torrent-add') {
        expect(body.arguments['metainfo']).toBe(Buffer.from(META).toString('base64'))
        expect(body.arguments['download-dir']).toBe('/srv/seed')
        return json({ result: 'success', arguments: { 'torrent-duplicate': { hashString: HASH } } })
      }
      if (body.method === 'torrent-get') return json({ result: 'success', arguments: { torrents: [{ hashString: HASH, percentDone: 1, error: 0 }] } })
      return json({ result: 'method name not recognized' })
    })
    const t = new Transmission({ name: 'tr', url: 'http://box:9091/transmission/rpc', username: 'u', password: 'p', downloadDir: '/srv/seed', fetch: f })
    await t.add(META, HASH, opts)
    expect(await t.progress(HASH)).toBe(1)
    expect(f.calls[0]!.headers['x-transmission-session-id']).toBe('')
    expect(f.calls.filter((c) => c.headers['x-transmission-session-id'] === 'tok')).toHaveLength(2)
  })

  it('an unknown torrent is null; a torrent error is thrown', async () => {
    let torrents: unknown[] = []
    const t = new Transmission({
      name: 'tr',
      url: 'http://box/transmission/rpc',
      fetch: fakeFetch(() => json({ result: 'success', arguments: { torrents } }))
    })
    expect(await t.progress(HASH)).toBeNull()
    torrents = [{ hashString: HASH, percentDone: 0, error: 3, errorString: 'No data found' }]
    await expect(t.progress(HASH)).rejects.toThrow(/No data found/)
  })
})

describe('Deluge', () => {
  it('logs in, connects the web UI to its daemon, adds and reads progress (0-100)', async () => {
    let connected = false
    const f = fakeFetch((c) => {
      const { method, params, id } = JSON.parse(c.body as string) as { method: string; params: unknown[]; id: number }
      const ok = (result: unknown, headers: Record<string, string> = {}): Response => json({ result, error: null, id }, { headers })
      if (method === 'auth.login') return ok(params[0] === 'deluge', { 'set-cookie': '_session_id=abc; Path=/json' })
      expect(c.headers['cookie']).toBe('_session_id=abc')
      if (method === 'web.connected') return ok(connected)
      if (method === 'web.get_hosts') return ok([['host1', '127.0.0.1', 58846, 'Online']])
      if (method === 'web.connect') {
        expect(params).toEqual(['host1'])
        connected = true
        return ok(null)
      }
      if (method === 'core.add_torrent_file') {
        expect(params[0]).toBe('article-01234567.thing.torrent')
        expect(params[2]).toEqual({ add_paused: false, download_location: '/dl' })
        return ok(HASH)
      }
      if (method === 'core.get_torrent_status') return ok({ progress: 42, state: 'Downloading' })
      return json({ result: null, error: { message: 'Unknown method', code: 2 }, id })
    })
    const d = new Deluge({ name: 'dl', url: 'http://box:8112', password: 'deluge', downloadLocation: '/dl', fetch: f })
    await d.add(META, HASH, opts)
    expect(connected).toBe(true)
    expect(await d.progress(HASH)).toBeCloseTo(0.42)
  })

  it('re-attaches the web UI when a restart detached it under a session that is still good', async () => {
    let connected = true
    let logins = 0
    let connects = 0
    const f = fakeFetch((c) => {
      const { method, id } = JSON.parse(c.body as string) as { method: string; id: number }
      const ok = (result: unknown, headers: Record<string, string> = {}): Response => json({ result, error: null, id }, { headers })
      if (method === 'auth.login') return logins++, ok(true, { 'set-cookie': '_session_id=s' })
      if (method === 'web.connected') return ok(connected)
      if (method === 'web.get_hosts') return ok([['host1', '127.0.0.1', 58846, 'Online']])
      if (method === 'web.connect') return connects++, (connected = true), ok(null)
      // as deluge-web answers any core.* call while it has no daemon
      if (!connected) return json({ result: null, error: { message: 'Unknown method', code: 2 }, id })
      if (method === 'core.add_torrent_file') return ok(HASH)
      return ok({ progress: 100 })
    })
    const d = new Deluge({ name: 'dl', url: 'http://box', password: 'x', fetch: f })
    expect(await d.progress(HASH)).toBe(1)
    connected = false // deluge-web restarted; the cookie still works
    await d.add(META, HASH, opts)
    connected = false
    expect(await d.progress(HASH)).toBe(1)
    expect({ logins, connects }).toEqual({ logins: 1, connects: 2 })
  })

  it('a method the daemon really lacks is reported after one re-attach, not retried forever', async () => {
    const f = fakeFetch((c) => {
      const { method, id } = JSON.parse(c.body as string) as { method: string; id: number }
      if (method === 'auth.login') return json({ result: true, error: null, id }, { headers: { 'set-cookie': '_session_id=s' } })
      if (method === 'web.connected') return json({ result: true, error: null, id })
      return json({ result: null, error: { message: 'Unknown method', code: 2 }, id })
    })
    await expect(new Deluge({ name: 'dl', url: 'http://box', password: 'x', fetch: f }).progress(HASH)).rejects.toThrow(/dl: core\.get_torrent_status: Unknown method/)
    expect(f.calls.length).toBe(5) // login, connected, call, connected, call
  })

  it('a duplicate add is success when the torrent is there', async () => {
    const f = fakeFetch((c) => {
      const { method, id } = JSON.parse(c.body as string) as { method: string; id: number }
      if (method === 'auth.login') return json({ result: true, error: null, id }, { headers: { 'set-cookie': '_session_id=s' } })
      if (method === 'web.connected') return json({ result: true, error: null, id })
      if (method === 'core.add_torrent_file') return json({ result: null, error: { message: 'Torrent already in session', code: 4 }, id })
      return json({ result: { progress: 100 }, error: null, id })
    })
    await new Deluge({ name: 'dl', url: 'http://box', password: 'x', fetch: f }).add(META, HASH, opts)
  })

  it('removing a torrent that is already gone is success; any other failure is not', async () => {
    let present = false
    const f = fakeFetch((c) => {
      const { method, id } = JSON.parse(c.body as string) as { method: string; id: number }
      if (method === 'auth.login') return json({ result: true, error: null, id }, { headers: { 'set-cookie': '_session_id=s' } })
      if (method === 'web.connected') return json({ result: true, error: null, id })
      // as Deluge 2.1 answers, live: an error for remove, {} for the status of an unknown hash
      if (method === 'core.remove_torrent') return json({ result: null, error: { message: `Failure: <class 'deluge.error.InvalidTorrentError'>: torrent_id ${HASH} not in session.`, code: 4 }, id })
      return json({ result: present ? { progress: 100 } : {}, error: null, id })
    })
    const d = new Deluge({ name: 'dl', url: 'http://box', password: 'x', fetch: f })
    await d.remove(HASH)
    present = true
    await expect(d.remove(HASH)).rejects.toThrow(/core\.remove_torrent/)
  })
})

describe('rTorrent', () => {
  it('encodes calls and reads scalar results and faults', () => {
    const x = xmlRpcCall('load.raw_start', ['', { base64: new Uint8Array([1, 2]) }, 'd.directory.set="/a&b"'])
    expect(x).toContain('<methodName>load.raw_start</methodName>')
    expect(x).toContain('<base64>AQI=</base64>')
    expect(x).toContain('d.directory.set="/a&amp;b"')
    expect(xmlRpcResult('<methodResponse><params><param><value><i8>123</i8></value></param></params></methodResponse>')).toEqual({ value: 123 })
    expect(xmlRpcResult('<methodResponse><params><param><value>plain</value></param></params></methodResponse>')).toEqual({ value: 'plain' })
    expect(
      xmlRpcResult(
        '<methodResponse><fault><value><struct><member><name>faultCode</name><value><i4>-501</i4></value></member><member><name>faultString</name><value><string>Could not find info-hash.</string></value></member></struct></value></fault></methodResponse>'
      )
    ).toEqual({ fault: 'Could not find info-hash.' })
  })

  it('loads the torrent pointed at the directory, and reads progress from bytes', async () => {
    let loaded = false
    const f = fakeFetch((c) => {
      const body = c.body as string
      const method = /<methodName>(.*?)<\/methodName>/.exec(body)![1]
      const v = (inner: string): Response => new Response(`<?xml version="1.0"?><methodResponse><params><param><value>${inner}</value></param></params></methodResponse>`)
      const fault = (): Response =>
        new Response('<methodResponse><fault><value><struct><member><name>faultString</name><value><string>Could not find info-hash.</string></value></member></struct></value></fault></methodResponse>')
      if (method === 'load.raw_start') {
        expect(body).toContain('d.directory.set="/srv/www/things"')
        loaded = true
        return v('<i4>0</i4>')
      }
      expect(body).toContain(HASH.toUpperCase())
      if (!loaded) return fault()
      if (method === 'd.size_bytes') return v('<i8>200</i8>')
      if (method === 'd.completed_bytes') return v('<i8>200</i8>')
      return fault()
    })
    const r = new Rtorrent({ name: 'rt', url: 'https://box/RPC2', directory: '/srv/www/things', fetch: f })
    expect(await r.progress(HASH)).toBeNull()
    await r.add(META, HASH, opts)
    expect(await r.progress(HASH)).toBe(1)
  })

  it('erasing a torrent that is already gone is success; a fault on one still there is not', async () => {
    let present = false
    const f = fakeFetch((c) => {
      const method = /<methodName>(.*?)<\/methodName>/.exec(c.body as string)![1]
      const fault = (): Response =>
        new Response('<methodResponse><fault><value><struct><member><name>faultString</name><value><string>Could not find info-hash.</string></value></member></struct></value></fault></methodResponse>')
      if (method === 'd.erase' || !present) return fault()
      return new Response('<methodResponse><params><param><value><i8>200</i8></value></param></params></methodResponse>')
    })
    const r = new Rtorrent({ name: 'rt', url: 'https://box/RPC2', directory: '/d', fetch: f })
    await r.remove(HASH)
    present = true
    await expect(r.remove(HASH)).rejects.toThrow(/d\.erase/)
  })
})

describe('stage', () => {
  it('says how many boxes took the torrent, not how many are configured', async () => {
    const dir = mkdtempSync(join(process.env['NEWSREAD_TEST_TMP'] ?? tmpdir(), 'newsread-stage-'))
    const box = (name: string, up: boolean) => ({
      name,
      kind: 'fake' as const,
      add: async () => {
        if (!up) throw new Error(`${name}: core.get_torrent_status: Unknown method`)
      },
      progress: async () => 0,
      remove: async () => undefined
    })
    const webseed = new DirWebSeed({ dir: join(dir, 'www'), baseUrl: 'https://seed.example/t' })
    const lines: string[] = []
    const log = { info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(`warn: ${m}`) }
    const input = { tar: new Uint8Array(2048), envelopeHash: '01234567'.repeat(8), type: 'article', outFile: join(dir, 'story.thing') }
    const some: Publisher = { webseed, boxes: [box('a', true), box('dl', false), box('c', true)], trackers: [], seedTimeoutMs: 1 }
    const rec = await stage(some, input, new Date('2026-12-06T00:00:00Z'), log)
    expect(rec.boxes['dl']).toEqual({ error: 'dl: core.get_torrent_status: Unknown method' })
    expect(lines.at(-1)).toMatch(/^staged article-01234567\.thing \([0-9a-f]{40}\) on 2 of 3 seed boxes$/)
    await stage({ ...some, boxes: [box('a', true)] }, input, new Date('2026-12-06T00:00:00Z'), log)
    expect(lines.at(-1)).toMatch(/\) on 1 seed box$/)
  })
})

describe('refill', () => {
  it('leaves a box that keeps refusing until the next pass; one torrent it will not take does not hold up the rest', async () => {
    const dir = mkdtempSync(join(process.env['NEWSREAD_TEST_TMP'] ?? tmpdir(), 'newsread-refill-'))
    const webseed = new DirWebSeed({ dir: join(dir, 'www'), baseUrl: 'https://seed.example/t' })
    const lines: string[] = []
    const log = { info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(`warn: ${m}`) }
    const now = new Date('2026-12-06T00:00:00Z')
    const asked: string[] = []
    let refuse: (hash: string) => boolean = () => true
    const dl = {
      name: 'dl',
      kind: 'fake' as const,
      add: async (_m: Uint8Array, h: string) => {
        asked.push(h)
        if (refuse(h)) throw new Error('dl: no')
      },
      progress: async () => 0,
      remove: async () => undefined
    }
    const p: Publisher = { webseed, boxes: [dl], trackers: [], seedTimeoutMs: 1 }
    const recs = []
    for (const n of [1, 2, 3, 4, 5]) recs.push(await stage(p, { tar: new Uint8Array(2048).fill(n), envelopeHash: `0${n}`.repeat(32), type: 'article', outFile: join(dir, `s${n}.thing`) }, now, log))
    const h = recs.map((r) => r.infohash)
    asked.length = lines.length = 0

    expect(await refill(p, recs, now, log)).toBe(0) // down: three questions, not five, and one line
    expect(asked).toEqual(h.slice(0, 3))
    expect(lines).toEqual(['warn: dl: still missing 5 announced torrents: dl: no'])

    asked.length = lines.length = 0
    refuse = (x) => x === h[1] // one torrent the box will never take
    expect(await refill(p, recs, now, log)).toBe(4)
    expect(asked).toEqual(h)
    expect(lines).toEqual(['dl: added 4 torrents it was missing', 'warn: dl: still missing 1 announced torrent: dl: no'])
    expect(recs.map((r) => !!r.boxes['dl']?.added)).toEqual([true, false, true, true, true])

    asked.length = lines.length = 0
    refuse = () => false
    expect(await refill(p, recs, now, log)).toBe(1)
    expect(await refill(p, recs, now, log)).toBe(0) // nothing missing: nothing asked, nothing said
    expect(asked).toEqual([h[1]])
    expect(lines).toEqual(['dl: added 1 torrent it was missing'])
  })
})

describe('HTTP errors', () => {
  it("say an HTML error page's title, not its first tag", async () => {
    const nginx = '<html>\r\n<head><title>401 Authorization Required</title></head>\r\n<body>\r\n<center><h1>401 Authorization Required</h1></center>\r\n</body>\r\n</html>\r\n'
    expect(bodySummary(nginx)).toBe('401 Authorization Required')
    expect(bodySummary('Fails.\nmore')).toBe('Fails.')
    expect(bodySummary('<html><body>no title</body></html>')).toBe('')
    expect(bodySummary('')).toBe('')
    await expect(failed('rt: d.size_bytes', new Response(nginx, { status: 401 }))).rejects.toThrow('rt: d.size_bytes: HTTP 401 — 401 Authorization Required')
  })

  it('a box run without a login says so when it is asked for one', async () => {
    const f = fakeFetch(() => new Response('<html><head><title>401 Authorization Required</title></head></html>', { status: 401 }))
    const pub = createPublisher(
      defineConfig({
        sites: [],
        publish: {
          trackers: ['udp://t:1/announce'],
          webseed: { kind: 'dir', dir: '/d', baseUrl: 'https://w' },
          seedboxes: [
            { kind: 'rtorrent', name: 'rt', url: 'http://dev:8000/RPC2', directory: '/d' },
            { kind: 'rtorrent', name: 'rt2', url: 'http://dev:8001/RPC2', directory: '/d' }
          ]
        }
      }).publish!,
      { file: '/s.json', seedboxes: { rt2: { username: 'u', password: 'p' } } },
      f
    )
    await expect(pub.boxes[0]!.progress(HASH)).rejects.toThrow(
      'rt: d.size_bytes: HTTP 401 — 401 Authorization Required (no seedboxes.rt entry in /s.json, so no login was sent)'
    )
    // with an entry, a 401 is just a wrong login
    await expect(pub.boxes[1]!.progress(HASH)).rejects.toThrow(/HTTP 401 — 401 Authorization Required$/)
  })
})

describe('webseeds', () => {
  it('dir: writes the file and returns its public URL; refuses path tricks', async () => {
    const dir = mkdtempSync(join(process.env['NEWSREAD_TEST_TMP'] ?? tmpdir(), 'newsread-ws-'))
    const w = new DirWebSeed({ dir, baseUrl: 'https://seed.example/things/' })
    const url = await w.put('article-01234567.thing', new Uint8Array([9, 8, 7]))
    expect(url).toBe('https://seed.example/things/article-01234567.thing')
    expect([...readFileSync(join(dir, 'article-01234567.thing'))]).toEqual([9, 8, 7])
    await expect(w.put('../etc/passwd', new Uint8Array(1))).rejects.toThrow(/unsafe/)
    await expect(w.put('a/b', new Uint8Array(1))).rejects.toThrow(/unsafe/)
  })

  it('ssh: one bounded ssh per file, written aside then renamed, args quoted', async () => {
    const runs: { args: string[]; input: Uint8Array; timeoutMs: number }[] = []
    const ssh: SshRunner = async (args, input, timeoutMs) => void runs.push({ args, input, timeoutMs })
    const w = new SshWebSeed({ host: 'newsread@dev', dir: "/var/www/it's", baseUrl: 'https://dev.example/n/', port: 2222, ssh })
    const url = await w.put('article-01234567.thing', new Uint8Array([9, 8, 7]))
    expect(url).toBe('https://dev.example/n/article-01234567.thing')
    const r = runs[0]!
    expect([...r.input]).toEqual([9, 8, 7])
    expect(r.timeoutMs).toBe(60_000)
    expect(r.args).toContain('BatchMode=yes')
    expect(r.args).toContain('ServerAliveInterval=5')
    expect(r.args.slice(-3, -1)).toEqual(['--', 'newsread@dev'])
    expect(r.args[r.args.indexOf('-p') + 1]).toBe('2222')
    const cmd = r.args.at(-1)!
    expect(cmd).toContain(`cd ${shellQuote("/var/www/it's")}`)
    expect(cmd).toMatch(/cat > '\.article-01234567\.thing\.tmp' && mv -f '\.article-01234567\.thing\.tmp' 'article-01234567\.thing'$/)
    await w.remove('article-01234567.thing')
    expect(runs[1]!.args.at(-1)).toBe(`rm -f ${shellQuote("/var/www/it's/article-01234567.thing")}`)
    await expect(w.put('../x', new Uint8Array(1))).rejects.toThrow(/unsafe/)
    expect(() => new SshWebSeed({ host: '-oProxyCommand=x', dir: '/d', baseUrl: 'https://d', ssh })).toThrow(/bad ssh host/)
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`)
  })

  it('SigV4 matches the AWS test suite (get-vanilla)', () => {
    // AWS Signature Version 4 test suite, "get-vanilla".
    const h = signV4({
      method: 'GET',
      url: new URL('https://example.amazonaws.com/'),
      headers: {},
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      region: 'us-east-1',
      service: 'service',
      date: new Date('2015-08-30T12:36:00Z'),
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' }
    })
    expect(h['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31'
    )
  })

  it('s3: PUTs path-style with a content hash and returns the public URL', async () => {
    const f = fakeFetch(() => new Response('', { status: 200 }))
    const w = new S3WebSeed({
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'things',
      region: 'auto',
      publicBaseUrl: 'https://seed.example',
      prefix: 'a/',
      accessKeyId: 'k',
      secretAccessKey: 's',
      fetch: f,
      now: () => new Date('2026-11-11T00:00:00Z')
    })
    const url = await w.put('article-01234567.thing', new Uint8Array([1, 2, 3]))
    expect(url).toBe('https://seed.example/a/article-01234567.thing')
    const c = f.calls[0]!
    expect(c.method).toBe('PUT')
    expect(c.url).toBe('https://acct.r2.cloudflarestorage.com/things/a/article-01234567.thing')
    expect(c.headers['x-amz-content-sha256']).toBe('039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81')
    expect(c.headers['authorization']).toMatch(/^AWS4-HMAC-SHA256 Credential=k\/20261111\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/)
    expect(c.headers['host']).toBeUndefined()
  })

  it('check: HEAD must answer 200 with the right length', async () => {
    let len = '3'
    const w = new DirWebSeed({ dir: '/nonexistent', baseUrl: 'https://s', fetch: fakeFetch(() => new Response(null, { status: 200, headers: { 'content-length': len } })) })
    expect(await w.check('https://s/x', 3)).toBe(true)
    len = '4'
    expect(await w.check('https://s/x', 3)).toBe(false)
  })
})
