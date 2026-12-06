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
    }
  ]
})
