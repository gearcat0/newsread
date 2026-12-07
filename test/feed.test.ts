import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { parseFeed, FeedError } from '../src/feed.js'
import { FeedDiscoverer, type FeedMeta } from '../src/discover.js'
import { fakeHttp } from './helpers/fakeHttp.js'
import type { Site } from '../src/config.js'

const fx = (n: string): string => readFileSync(new URL(`./fixtures/feeds/${n}`, import.meta.url), 'utf8')

const NEWS_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">
  <url><loc>https://example.com/category/business</loc><changefreq>hourly</changefreq></url>
  <url>
    <loc>https://example.com/news/1</loc>
    <lastmod>2026-12-07T17:30:00+07:00</lastmod>
    <news:news>
      <news:publication><news:name>Example</news:name><news:language>en</news:language></news:publication>
      <news:publication_date>2026-12-07T17:01:00+07:00</news:publication_date>
      <news:title><![CDATA[Bids &amp; tenders]]></news:title>
    </news:news>
  </url>
  <url><loc>https://example.com/news/2</loc><lastmod>2026-11-01T00:00:00Z</lastmod></url>
</urlset>`

const SITEMAP_INDEX = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://example.com/post-sitemap1.xml</loc><lastmod>2026-04-27T13:57:39+00:00</lastmod></sitemap>
  <sitemap><loc>https://example.com/post-sitemap2.xml</loc><lastmod>2026-12-07T08:00:00+00:00</lastmod></sitemap>
  <sitemap><loc>https://example.com/undated.xml</loc></sitemap>
</sitemapindex>`

describe('parseFeed', () => {
  it('RSS 2.0: CDATA titles, entities, relative links, guid permalinks', () => {
    const f = parseFeed(fx('rss2.xml'), 'https://example.com/feed.xml')
    expect(f.title).toBe('The Example Times & Herald')
    expect(f.items.map((i) => i.url)).toEqual([
      'https://example.com/story/1?utm_source=rss',
      'https://example.com/story/2',
      'https://example.com/story/3'
    ])
    expect(f.items[0]!.title).toBe('Scaffolding goes up on Monday & Tuesday')
    expect(f.items[0]!.published).toBe('Thu, 03 Sep 2026 06:00:00 GMT')
    expect(f.items[0]!.id).toBe('tag:example.com,2026:1')
  })
  it('Atom: alternate link selection, html titles stripped, dates', () => {
    const f = parseFeed(fx('atom.xml'), 'https://example.com/feed.atom')
    expect(f.title).toBe('Example Atom')
    expect(f.items.map((i) => i.url)).toEqual(['https://example.com/story/10', 'https://example.com/story/11'])
    expect(f.items[0]!.title).toBe('Works begin at the north face')
    expect(f.items[0]!.published).toBe('2026-09-03T06:00:00Z')
    expect(f.items[0]!.updated).toBe('2026-09-04T07:00:00Z')
    expect(f.items[1]!.published).toBeUndefined()
  })
  it('RDF / RSS 1.0', () => {
    const f = parseFeed(fx('rdf.xml'), 'https://example.com/rss1')
    expect(f.title).toBe('Example RSS 1.0')
    expect(f.items).toEqual([{ url: 'https://example.com/story/20', title: 'RDF story', published: '2026-09-03T06:00:00+02:00' }])
  })
  it('news sitemap: titles and dates from news:news, lastmod as updated', () => {
    const f = parseFeed(NEWS_SITEMAP, 'https://example.com/sitemap/latest')
    expect(f.sitemap).toBe(true)
    expect(f.items).toEqual([
      { url: 'https://example.com/category/business' },
      { url: 'https://example.com/news/1', title: 'Bids & tenders', published: '2026-12-07T17:01:00+07:00', updated: '2026-12-07T17:30:00+07:00' },
      { url: 'https://example.com/news/2', updated: '2026-11-01T00:00:00Z' }
    ])
  })
  it('sitemap index: lists the sitemaps, no items', () => {
    const f = parseFeed(SITEMAP_INDEX, 'https://example.com/sitemap_index.xml')
    expect(f.items).toEqual([])
    expect(f.sitemaps).toEqual([
      { url: 'https://example.com/post-sitemap1.xml', lastmod: '2026-04-27T13:57:39+00:00' },
      { url: 'https://example.com/post-sitemap2.xml', lastmod: '2026-12-07T08:00:00+00:00' },
      { url: 'https://example.com/undated.xml' }
    ])
  })
  it('rejects non-feeds', () => {
    expect(() => parseFeed('<html><body>nope</body></html>', 'https://x/')).toThrow(FeedError)
  })
})

describe('FeedDiscoverer', () => {
  const site: Site = {
    id: 'ex',
    publisher: 'Example',
    hosts: ['example.com'],
    feeds: ['https://example.com/feed.xml', 'https://example.com/feed.atom'],
    urlFilter: (u) => !u.pathname.endsWith('/11')
  }
  it('merges feeds, normalises and dedupes URLs, applies urlFilter, records etags', async () => {
    const http = fakeHttp({
      'https://example.com/feed.xml': { body: fx('rss2.xml'), headers: { etag: '"A"', 'last-modified': 'Thu, 03 Sep 2026 06:00:00 GMT' } },
      'https://example.com/feed.atom': { body: fx('atom.xml') }
    })
    const store = new Map<string, { etag?: string; lastModified?: string; lastChecked?: string }>()
    const logs: string[] = []
    const found = await new FeedDiscoverer().discover(site, {
      http,
      feedState: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) },
      now: () => new Date('2026-09-04T00:00:00Z'),
      log: (m) => logs.push(m)
    })
    expect(found.map((d) => d.url)).toEqual([
      'https://example.com/story/1', // utm stripped
      'https://example.com/story/2',
      'https://example.com/story/3',
      'https://example.com/story/10'
      // /11 filtered out
    ])
    expect(found[0]!.source).toBe('https://example.com/feed.xml')
    expect(store.get('https://example.com/feed.xml')).toEqual({
      etag: '"A"',
      lastModified: 'Thu, 03 Sep 2026 06:00:00 GMT',
      lastChecked: '2026-09-04T00:00:00.000Z'
    })
    expect(logs).toEqual([])
  })
  it('sends conditional headers and treats 304 as nothing new', async () => {
    const http = fakeHttp({
      'https://example.com/feed.xml': (opts) => (opts.etag === '"A"' ? { status: 304 } : { body: fx('rss2.xml') }),
      'https://example.com/feed.atom': { status: 500 }
    })
    const store = new Map<string, FeedMeta>([['https://example.com/feed.xml', { etag: '"A"' }]])
    const logs: string[] = []
    const found = await new FeedDiscoverer().discover(site, {
      http,
      feedState: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) },
      now: () => new Date(),
      log: (m) => logs.push(m)
    })
    expect(found).toEqual([])
    expect(http.calls[0]!.opts.etag).toBe('"A"')
    expect(store.get('https://example.com/feed.xml')?.etag).toBe('"A"')
    expect(logs).toEqual(['feed https://example.com/feed.atom: HTTP 500'])
  })
  it('sitemap: takes only recent, dated entries', async () => {
    const http = fakeHttp({ 'https://example.com/sitemap/latest': { body: NEWS_SITEMAP } })
    const store = new Map<string, FeedMeta>()
    const found = await new FeedDiscoverer().discover(
      { id: 'ex', hosts: ['example.com'], feeds: ['https://example.com/sitemap/latest'] },
      { http, feedState: { get: (k) => store.get(k), set: (k, v) => void store.set(k, v) }, now: () => new Date('2026-12-08T00:00:00Z'), log: () => undefined }
    )
    // the category page has no date; /news/2 was last touched five weeks ago
    expect(found).toEqual([
      { url: 'https://example.com/news/1', source: 'https://example.com/sitemap/latest', title: 'Bids & tenders', published: '2026-12-07T17:01:00+07:00', updated: '2026-12-07T17:30:00+07:00' }
    ])
  })
  it('sitemap index: follows only the sitemaps that changed lately, each with its own validators', async () => {
    const child = `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://example.com/2026/01/02/old/</loc><lastmod>2026-01-02T00:00:00Z</lastmod></url>
      <url><loc>https://example.com/2026/12/07/new/</loc><lastmod>2026-12-07T07:00:00Z</lastmod></url>
    </urlset>`
    const http = fakeHttp({
      'https://example.com/sitemap_index.xml': { body: SITEMAP_INDEX },
      'https://example.com/post-sitemap2.xml': (opts) => (opts.lastModified ? { status: 304 } : { body: child, headers: { 'last-modified': 'Mon, 07 Dec 2026 08:00:00 GMT' } })
    })
    const store = new Map<string, FeedMeta>()
    const ctx = { http, feedState: { get: (k: string) => store.get(k), set: (k: string, v: FeedMeta) => void store.set(k, v) }, now: () => new Date('2026-12-08T00:00:00Z'), log: () => undefined }
    const s: Site = { id: 'ex', hosts: ['example.com'], feeds: ['https://example.com/sitemap_index.xml'] }
    const found = await new FeedDiscoverer().discover(s, ctx)
    expect(http.calls.map((c) => c.url)).toEqual(['https://example.com/sitemap_index.xml', 'https://example.com/post-sitemap2.xml'])
    expect(found).toEqual([{ url: 'https://example.com/2026/12/07/new/', source: 'https://example.com/post-sitemap2.xml', updated: '2026-12-07T07:00:00Z' }])
    expect(await new FeedDiscoverer().discover(s, ctx)).toEqual([])
    expect(http.calls[3]!.opts.lastModified).toBe('Mon, 07 Dec 2026 08:00:00 GMT')
  })
})
