import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkMarkdown, compose, isDirectBodyHost, prepare, reviewPrompt } from './duetSteps.js'
import type { NewsItem } from './types.js'

const NOW = new Date()
const item = (over: Partial<NewsItem>): NewsItem => ({
  source: 'hacker-news',
  title: 'Claude test',
  url: 'https://duet-test.example/a',
  publishedAt: NOW,
  ...over,
})
const direct = item({ source: 'qiita', title: 'Claude を直接取得する記事', url: 'https://qiita.com/duet-test/items/1' })
const linked = item({ title: 'Claude linked story for duet test', url: 'https://duet-test.example/linked' })
const enrich = async (items: NewsItem[]): Promise<NewsItem[]> => items.map((i) => ({ ...i, bodyText: `本文 ${i.url}` }))

const markdown = (cards: string[]): string =>
  ['## 本日のハイライト', '- あ', '- い', '- う', '', '## カテゴリ別まとめ', '', `### その他（${cards.length}件）`, '', ...cards].join('\n')
const card = (url: string, title = '題名 [注] (2)'): string => `#### [${title}](${url})\n<sub>qiita</sub>\n\n本文\n\n---\n`

let dir: string
beforeEach(async () => {
  dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'duet-')), 'work')
})
afterEach(async () => {
  await fs.rm(path.dirname(dir), { recursive: true, force: true })
})

describe('isDirectBodyHost', () => {
  it('許可したサイトだけを直接取得の対象にする', () => {
    expect(isDirectBodyHost('https://qiita.com/a')).toBe(true)
    expect(isDirectBodyHost('https://qiita.com.example.net/a')).toBe(false)
    expect(isDirectBodyHost('こわれた URL')).toBe(false)
  })
})

describe('checkMarkdown', () => {
  it('渡した記事だけのカードなら合格する', () => {
    expect(checkMarkdown(markdown([card(direct.url), card(linked.url)]), [direct, linked])).toEqual([])
  })

  it('渡していないリンク・重複・カード無し・見出し欠落を見つける', () => {
    expect(checkMarkdown(markdown([card('https://evil.example/')]), [direct]).join()).toContain('取得した記事に無いリンク')
    expect(checkMarkdown(markdown([card(direct.url), card(direct.url)]), [direct]).join()).toContain('重複')
    expect(checkMarkdown(markdown([]), [direct]).join()).toContain('記事カードが 1 件も無い')
    expect(checkMarkdown(markdown(['#### リンク無しの題名\n']), [direct]).join()).toContain('リンク形式でない')
    expect(checkMarkdown(card(direct.url), [direct])).toHaveLength(2)
  })
})

describe('prepare → compose → review', () => {
  it('直接取れない記事は Claude に読ませ、読めなかった記事は載せない', async () => {
    const other = item({ title: 'Claude unreadable story for duet', url: 'https://duet-test.example/unreadable' })
    const w = await prepare([direct, linked, other], dir, NOW, enrich)
    expect(w.toRead.map((r) => r.url).sort()).toEqual([linked.url, other.url].sort())

    const id = w.toRead.find((r) => r.url === linked.url)!.id
    await fs.writeFile(path.join(dir, 'bodies', `${id}.txt`), 'Claude が読んだ内容')
    expect(await compose(dir, NOW)).toEqual({ fresh: 2, recurring: 0 })

    const prompt = await fs.readFile(path.join(dir, 'summary-prompt.md'), 'utf8')
    expect(prompt).toContain('Claude が読んだ内容')
    expect(prompt).not.toContain(other.url)

    await fs.writeFile(path.join(dir, 'draft.md'), markdown([card(direct.url), card(other.url)]))
    await expect(reviewPrompt(dir, NOW)).rejects.toThrow('取得した記事に無いリンク')
    await fs.writeFile(path.join(dir, 'draft.md'), markdown([card(direct.url), card(linked.url)]))
    await reviewPrompt(dir, NOW)
    expect(await fs.readFile(path.join(dir, 'review-prompt.md'), 'utf8')).toContain(linked.url)
  })

  it('日付をまたいだ作業フォルダは使わない', async () => {
    await prepare([direct], dir, NOW, enrich)
    await expect(compose(dir, new Date(NOW.getTime() + 86_400_000))).rejects.toThrow('prepare からやり直してください')
  })
})
