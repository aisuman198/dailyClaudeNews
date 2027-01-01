import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchAnthropicBlog, fetchOpenAiBlog, fetchZenn, fetchQiita, pickRoundRobin } from './fetcher.js'
import type { NewsItem } from './types.js'

// lookback 期間 (既定 7 日) の内側に入るよう、実行時刻からの相対で日付を作る
function daysAgoIso(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return d.toISOString()
}

const ANTHROPIC_SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>https://www.anthropic.com/news/claude-next-model</loc>
    <lastmod>${daysAgoIso(1)}</lastmod>
  </url>
  <url>
    <loc>https://www.anthropic.com/research/interpretability-update</loc>
    <lastmod>${daysAgoIso(2)}</lastmod>
  </url>
  <url>
    <loc>https://www.anthropic.com/pricing</loc>
    <lastmod>${daysAgoIso(1)}</lastmod>
  </url>
  <url>
    <loc>https://www.anthropic.com/news/very-old-post</loc>
    <lastmod>${daysAgoIso(365)}</lastmod>
  </url>
</urlset>`

// 実際の https://zenn.dev/topics/<topic>/feed と同じ RSS 2.0 の形
const ZENN_RSS_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss xmlns:atom="http://www.w3.org/2005/Atom" version="2.0">
  <channel>
    <title><![CDATA[Zennの「Claude」のフィード]]></title>
    <link>https://zenn.dev/topics/claude</link>
    <item>
      <title><![CDATA[Anthropic の新モデル解説]]></title>
      <link>https://zenn.dev/user/articles/def456</link>
      <guid isPermaLink="true">https://zenn.dev/user/articles/def456</guid>
      <pubDate>Tue, 09 Jun 2026 00:00:00 GMT</pubDate>
    </item>
    <item>
      <title><![CDATA[Claude Code 入門]]></title>
      <link>https://zenn.dev/user/articles/abc123</link>
      <guid isPermaLink="true">https://zenn.dev/user/articles/abc123</guid>
      <pubDate>Wed, 10 Jun 2026 00:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`

const QIITA_RESPONSE = [
  { title: 'Claude API 完全ガイド', url: 'https://qiita.com/user/items/aaa', created_at: '2026-06-10T00:00:00+09:00', likes_count: 120 },
  { title: 'Anthropic SDK 入門', url: 'https://qiita.com/user/items/bbb', created_at: '2026-06-09T00:00:00+09:00', likes_count: 80 },
]

describe('fetchAnthropicBlog', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => ANTHROPIC_SITEMAP,
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('sitemap の loc / lastmod をパースして NewsItem にする', async () => {
    const items = await fetchAnthropicBlog()
    expect(items.length).toBeGreaterThan(0)
    expect(items[0]!.source).toBe('anthropic-blog')
    expect(items[0]!.url).toBe('https://www.anthropic.com/news/claude-next-model')
    expect(items[0]!.title).toBe('Claude Next Model')
    expect(Number.isNaN(items[0]!.publishedAt.getTime())).toBe(false)
  })

  it('news / research / engineering 以外のパスを除外する', async () => {
    const items = await fetchAnthropicBlog()
    expect(items.map((i) => i.url)).not.toContain('https://www.anthropic.com/pricing')
  })

  it('lookback 期間より古い記事を除外する', async () => {
    const items = await fetchAnthropicBlog()
    expect(items.map((i) => i.url)).not.toContain('https://www.anthropic.com/news/very-old-post')
  })

  it('url ノードが 1 件だけでも配列として扱う', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => `<urlset><url><loc>https://www.anthropic.com/news/solo</loc><lastmod>${daysAgoIso(1)}</lastmod></url></urlset>`,
    }))
    const items = await fetchAnthropicBlog()
    expect(items).toHaveLength(1)
    expect(items[0]!.url).toBe('https://www.anthropic.com/news/solo')
  })

  it('throws when HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    await expect(fetchAnthropicBlog()).rejects.toThrow('500')
  })
})

describe('fetchZenn', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => ZENN_RSS_FEED,
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('returns NewsItems with source=zenn', async () => {
    const items = await fetchZenn()
    expect(items.length).toBeGreaterThan(0)
    expect(items[0]!.source).toBe('zenn')
  })

  it('parses title and url correctly', async () => {
    const items = await fetchZenn()
    expect(items[0]!.title).toBe('Claude Code 入門')
    expect(items[0]!.url).toBe('https://zenn.dev/user/articles/abc123')
    expect(items[0]!.publishedAt.toISOString()).toBe('2026-06-10T00:00:00.000Z')
  })

  it('sorts by publishedAt descending', async () => {
    const items = await fetchZenn()
    for (let i = 1; i < items.length; i++) {
      expect(items[i - 1]!.publishedAt.getTime()).toBeGreaterThanOrEqual(items[i]!.publishedAt.getTime())
    }
  })

  it('throws when HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(fetchZenn()).rejects.toThrow('503')
  })
})

describe('fetchQiita', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => QIITA_RESPONSE,
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('returns NewsItems with source=qiita', async () => {
    const items = await fetchQiita()
    expect(items.length).toBeGreaterThan(0)
    expect(items[0]!.source).toBe('qiita')
  })

  it('parses title and url correctly', async () => {
    const items = await fetchQiita()
    const titles = items.map((i) => i.title)
    expect(titles).toContain('Claude API 完全ガイド')
  })

  it('sorts by score descending', async () => {
    const items = await fetchQiita()
    for (let i = 1; i < items.length; i++) {
      expect(items[i - 1]!.score ?? 0).toBeGreaterThanOrEqual(items[i]!.score ?? 0)
    }
  })

  it('deduplicates by URL across tags', async () => {
    const dupeResponse = [...QIITA_RESPONSE, QIITA_RESPONSE[0]!]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => dupeResponse,
    }))
    const items = await fetchQiita()
    const urls = items.map((i) => i.url)
    expect(new Set(urls).size).toBe(urls.length)
  })

  it('throws when HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 429 }))
    await expect(fetchQiita()).rejects.toThrow('429')
  })
})

const OPENAI_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>OpenAI News</title>
    <item>
      <title><![CDATA[Introducing GPT-5-Codex]]></title>
      <link>https://openai.com/index/introducing-gpt-5-codex</link>
      <pubDate>${new Date(daysAgoIso(1)).toUTCString()}</pubDate>
    </item>
    <item>
      <title>Codex is now generally available</title>
      <link>https://openai.com/index/codex-now-generally-available</link>
      <pubDate>${new Date(daysAgoIso(2)).toUTCString()}</pubDate>
    </item>
    <item>
      <title>Introducing ChatGPT Atlas</title>
      <link>https://openai.com/index/introducing-chatgpt-atlas</link>
      <pubDate>${new Date(daysAgoIso(1)).toUTCString()}</pubDate>
    </item>
    <item>
      <title>Codex old announcement</title>
      <link>https://openai.com/index/codex-old</link>
      <pubDate>${new Date(daysAgoIso(365)).toUTCString()}</pubDate>
    </item>
  </channel>
</rss>`

describe('fetchOpenAiBlog', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => OPENAI_RSS,
    }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('Codex 関連の記事だけを source=openai-blog で返す', async () => {
    const items = await fetchOpenAiBlog()
    expect(items.map((i) => i.url)).toEqual([
      'https://openai.com/index/introducing-gpt-5-codex',
      'https://openai.com/index/codex-now-generally-available',
    ])
    expect(items[0]!.source).toBe('openai-blog')
    expect(items[0]!.title).toBe('Introducing GPT-5-Codex')
  })

  it('throws when HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502 }))
    await expect(fetchOpenAiBlog()).rejects.toThrow('502')
  })
})

describe('pickRoundRobin', () => {
  const mk = (url: string): NewsItem => ({ source: 'zenn', title: url, url, publishedAt: new Date() })

  it('記事数の多いトピックが枠を独占せず、各トピックから順に取る', () => {
    const claude = ['c1', 'c2', 'c3', 'c4', 'c5'].map(mk)
    const codex = ['x1', 'x2'].map(mk)
    const picked = pickRoundRobin([claude, codex], 4)
    expect(picked.map((i) => i.url)).toEqual(['c1', 'x1', 'c2', 'x2'])
  })

  it('トピック間で重複する URL は 1 回だけ採用し、残りの枠は他で埋める', () => {
    const a = ['dup', 'a2'].map(mk)
    const b = ['dup', 'b2'].map(mk)
    const picked = pickRoundRobin([a, b], 10)
    expect(picked.map((i) => i.url)).toEqual(['dup', 'b2', 'a2'])
  })
})
