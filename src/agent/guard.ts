// The agent fetches what the broker asks for, from a machine that usually sits
// on a home network. So it only ever fetches public http(s) addresses: a
// broker that is wrong, or taken over, must not be able to make it read the
// router's admin page or a service on localhost. Redirects are followed by
// hand so that every hop is checked, not just the first.
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

const PRIVATE = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]
] as const) PRIVATE.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [
  ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]
] as const) PRIVATE.addSubnet(net, bits, 'ipv6')

/** Is this IP literal a public, routable address? (BlockList checks IPv4-mapped IPv6 against the IPv4 rules.) */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip)
  if (!v) return false
  return !PRIVATE.check(ip, v === 4 ? 'ipv4' : 'ipv6')
}

export type Resolver = (host: string) => Promise<string[]>

const dnsResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

export class GuardError extends Error {
  override name = 'GuardError'
}

/** Throws unless `url` is http(s) and every address its host resolves to is public. */
export async function assertPublicUrl(url: string, resolve: Resolver = dnsResolver): Promise<void> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw new GuardError(`not a URL: ${url}`)
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new GuardError(`refused: ${u.protocol} URLs are not fetched`)
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const addrs = isIP(host) ? [host] : await resolve(host).catch(() => [] as string[])
  if (!addrs.length) throw new GuardError(`refused: ${host} does not resolve`)
  const bad = addrs.find((a) => !isPublicAddress(a))
  if (bad) throw new GuardError(`refused: ${host} is not a public address (${bad})`)
}

const MAX_REDIRECTS = 5

/** A `fetch` that checks every hop with `assertPublicUrl`. It ignores `init.redirect`. */
export function guardedFetch(fetchImpl: typeof fetch = fetch, resolve: Resolver = dnsResolver): typeof fetch {
  return (async (input: string | URL | Request, init: RequestInit = {}) => {
    let url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    for (let hop = 0; ; hop++) {
      await assertPublicUrl(url, resolve)
      const res = await fetchImpl(url, { ...init, redirect: 'manual' })
      const loc = res.headers.get('location')
      if (![301, 302, 303, 307, 308].includes(res.status) || !loc) {
        // A manual fetch reports the URL it asked for; callers want the last hop.
        if (!res.url) Object.defineProperty(res, 'url', { value: url })
        return res
      }
      await res.body?.cancel().catch(() => undefined)
      if (hop >= MAX_REDIRECTS) throw new GuardError(`too many redirects from ${url}`)
      url = new URL(loc, url).href
    }
  }) as typeof fetch
}
