import { defineConfig } from './src/config.js'

// Sites you read. Everything except id/hosts/feeds is optional — see src/config.ts.
export default defineConfig({
  sites: [
    {
      id: 'guardian',
      publisher: 'The Guardian',
      hosts: ['theguardian.com'],
      feeds: ['https://www.theguardian.com/world/rss'],
      urlFilter: (u) => !/\/live\/|\/video\/|\/gallery\/|\/audio\//.test(u.pathname)
    },
    {
      id: 'bangkokpost',
      publisher: 'Bangkok Post',
      hosts: ['bangkokpost.com'],
      feeds: ['https://www.bangkokpost.com/rss/data/most-recent.xml'],
      // the "PUBLISHED :" line above the story
      removeSelectors: ['.article-info'],
      urlFilter: (u) => !/^\/(video|photo|podcast)\//.test(u.pathname)
    },
    {
      id: 'cbc',
      publisher: 'CBC News',
      hosts: ['cbc.ca'],
      feeds: ['https://www.cbc.ca/webfeed/rss/rss-topstories'],
      // section label, summary (it is the deck), byline, author bio, related links,
      // the listen-to-this widget, and video players (they are placeholders without scripts)
      removeSelectors: [
        '.detail-link-label',
        '.detailSummary',
        '.byline',
        '.authorprofile',
        '.relatedlinks',
        '[class^="textToSpeech-"]',
        '[class^="similarLinksContainer-"]',
        '.mediaEmbed:has(.player-placeholder-ui)'
      ],
      urlFilter: (u) => u.pathname.startsWith('/news/')
    },
    {
      id: 'pattayanews',
      publisher: 'The Pattaya News',
      hosts: ['thepattayanews.com'],
      feeds: ['https://thepattayanews.com/feed/'],
      // its description is the story's opening cut off mid-sentence, not a deck
      metadata: (meta) => {
        if (meta.deck && /(\[…\]|…|\.\.\.)$/.test(meta.deck)) delete meta.deck
        return meta
      }
    },
    {
      id: 'nation',
      publisher: 'The Nation',
      hosts: ['nationthailand.com'],
      // no RSS; this is its Google News sitemap. Stories end in a number, which
      // leaves out the front page and section pages; /vdo/ is video.
      feeds: ['https://api.nationthailand.com/sitemap/latest'],
      urlFilter: (u) => /\/\d+$/.test(u.pathname) && !u.pathname.startsWith('/vdo/')
    },
    {
      id: 'noticer',
      publisher: 'The Noticer',
      hosts: ['noticer.news'],
      feeds: ['https://www.noticer.news/feed/'],
      // The page metadata credits every story to "The Noticer" and lists the
      // section as "Australia, Opinion, OPINION, Ray Pistol": categories, the
      // same again as tags, then the writer. The visible byline has the writer.
      metadata: (meta, doc) => {
        const byline = doc.querySelector('.elementor-post-info__item--type-author')?.textContent?.trim()
        if (byline) meta.authors = [byline]
        if (meta.section) {
          const drop = new Set(meta.authors.map((a) => a.toLowerCase()))
          const parts: string[] = []
          for (const part of meta.section.split(',').map((x) => x.trim())) {
            if (!part || drop.has(part.toLowerCase())) continue
            drop.add(part.toLowerCase())
            parts.push(part)
          }
          if (parts.length) meta.section = parts.join(', ')
          else delete meta.section
        }
        return meta
      }
    }
  ]
})
