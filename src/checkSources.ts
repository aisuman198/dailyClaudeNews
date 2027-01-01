import { enrichWithBodies } from './articleFetcher.js'
import { config } from './config.js'
import { dedupe } from './deduper.js'
import { fetchAnthropicBlog, fetchHackerNews, fetchOpenAiBlog, fetchQiita, fetchZenn } from './fetcher.js'
import { prioritizeAndPad } from './priorityFilter.js'
import { redact } from './redact.js'
import type { NewsItem } from './types.js'

// 実行環境からニュース元に接続できるかだけを確かめる。
// 要約・ファイル書き込み・git・通知のモジュールは読み込まないため、何も公開しない。
async function main(): Promise<void> {
  const sources: Array<[string, () => Promise<NewsItem[]>]> = [
    ['Anthropic', fetchAnthropicBlog],
    ['Hacker News', () => fetchHackerNews(config.hnKeywords, config.hnMaxItems)],
    ['Zenn', fetchZenn],
    ['Qiita', fetchQiita],
    ['OpenAI', fetchOpenAiBlog],
  ]
  const all: NewsItem[] = []
  let failed = 0
  for (const [name, run] of sources) {
    try {
      const items = await run()
      all.push(...items)
      console.log(redact(`OK   ${name}: ${items.length} 件`))
    } catch (err) {
      failed += 1
      console.log(redact(`失敗 ${name}: ${(err as Error).message}`))
    }
  }

  const { items } = prioritizeAndPad(dedupe(all))
  const enriched = await enrichWithBodies(items)
  const ok = enriched.filter((i) => !!i.bodyText)
  console.log(redact(`本文の取得: ${ok.length} / ${enriched.length} 件`))
  for (const i of enriched.filter((e) => !e.bodyText)) {
    console.log(redact(`  取得できず: ${i.source} ${i.url}`))
  }

  if (failed > 0 || ok.length === 0) process.exit(1)
}

main().catch((err) => {
  console.error(redact(`失敗: ${(err as Error).message}`))
  process.exit(1)
})
