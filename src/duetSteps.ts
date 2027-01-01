import { promises as fs } from 'node:fs'
import path from 'node:path'
import { enrichWithBodies } from './articleFetcher.js'
import { fitBodiesToTotalLimit, truncateBody } from './bodyText.js'
import { loadCautions, persistCautions } from './cautionStore.js'
import { config, resolvePath } from './config.js'
import { dedupe, normalizeUrl } from './deduper.js'
import { pickHeroMatches } from './heroMatcher.js'
import { dropUnchangedRecurring, loadSeen, persist, split } from './historyFilter.js'
import { missingHeadings } from './markdownShape.js'
import { prioritizeAndPad } from './priorityFilter.js'
import { REVIEWER_SYSTEM_PROMPT, buildReviewPrompt, looksWellFormed, parseReviewOutput } from './reviewer.js'
import { SYSTEM_PROMPT, buildPrompt } from './summarizer.js'
import type { NewsItem } from './types.js'
import { formatDate, write } from './writer.js'

// Duet で毎日動かすための分割版パイプライン。
// Duet では `claude -p` を呼べない代わりに、実行中の Claude 自身が要約とレビューを書く。
//
//   prepare  取得・重複排除・本文取得         → Claude が読む記事の一覧 (to-read.json)
//   compose  Claude が読んだ本文を合流        → 要約の指示書 (summary-prompt.md)
//   review   Claude の要約 (draft.md) を検査  → レビューの指示書 (review-prompt.md)
//   finish   Claude のレビュー (reviewed.md)  → docs/daily と state を更新 (git には触れない)
//
// 公開は src/duetPublish.ts が担当する。

// 本文をプログラムが直接取りに行くサイト。Duet の通信設定で許可するホストと揃える。
// ここに無いサイト (Hacker News のリンク先) は Claude がウェブ閲覧で読む。
export const DIRECT_BODY_HOSTS: readonly string[] = ['www.anthropic.com', 'openai.com', 'zenn.dev', 'qiita.com']

export type ToRead = { id: string; title: string; url: string }

export type Workspace = {
  date: string
  /** prioritize 直後の全記事 (履歴に残す対象) */
  items: NewsItem[]
  fresh: NewsItem[]
  recurring: NewsItem[]
  toRead: ToRead[]
}

export type FinishResult = { date: string; files: string[]; message: string }

const file = (workDir: string, name: string): string => path.join(workDir, name)

export function isDirectBodyHost(url: string): boolean {
  try {
    return DIRECT_BODY_HOSTS.includes(new URL(url).hostname)
  } catch {
    return false
  }
}

export async function saveJson(filePath: string, value: unknown): Promise<void> {
  await fs.writeFile(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

const reviveDate = (i: NewsItem): NewsItem => ({ ...i, publishedAt: new Date(i.publishedAt) })

export async function loadWorkspace(workDir: string): Promise<Workspace> {
  const w = JSON.parse(await fs.readFile(file(workDir, 'workspace.json'), 'utf8')) as Workspace
  return { ...w, items: w.items.map(reviveDate), fresh: w.fresh.map(reviveDate), recurring: w.recurring.map(reviveDate) }
}

// 日付をまたいだ古い作業フォルダを使うと、昨日の記事を今日の日付で出してしまう。
function assertToday(date: string, now: Date): void {
  const today = formatDate(now)
  if (date !== today) throw new Error(`作業フォルダは ${date} のものです (今日は ${today})。prepare からやり直してください`)
}

export async function prepare(
  raw: NewsItem[],
  workDir: string,
  now: Date = new Date(),
  enrich: (items: NewsItem[]) => Promise<NewsItem[]> = enrichWithBodies,
): Promise<Workspace> {
  await fs.rm(workDir, { recursive: true, force: true })
  await fs.mkdir(file(workDir, 'bodies'), { recursive: true })

  const { items } = prioritizeAndPad(dedupe(raw))
  const seen = await loadSeen()
  const { fresh, recurring } = split(items, seen)

  const freshDirect = await enrich(fresh.filter((i) => isDirectBodyHost(i.url)))
  // 継続話題は「本文が変わったか」を前回のハッシュと比べて決める。Claude が読んだ文章は
  // 原文そのままではなく比較できないため、直接取れないサイトの継続話題は扱わない。
  const recurringDirect = await enrich(recurring.filter((i) => isDirectBodyHost(i.url)))

  const toRead = fresh
    .filter((i) => !isDirectBodyHost(i.url))
    .map((i, idx): ToRead => ({ id: String(idx + 1).padStart(2, '0'), title: i.title, url: i.url }))

  const byUrl = new Map(freshDirect.map((i) => [i.url, i]))
  const workspace: Workspace = {
    date: formatDate(now),
    items,
    fresh: fresh.map((i) => byUrl.get(i.url) ?? i),
    recurring: config.recurringDropUnchanged
      ? dropUnchangedRecurring(recurringDirect.filter((i) => !!i.bodyText), seen).kept
      : recurringDirect.filter((i) => !!i.bodyText),
    toRead,
  }
  await saveJson(file(workDir, 'workspace.json'), workspace)
  await saveJson(file(workDir, 'to-read.json'), toRead)
  return workspace
}

/** Claude が bodies/<id>.txt に書いた本文を合流し、本文のある記事だけを返す。 */
export async function mergeReadBodies(w: Workspace, workDir: string): Promise<NewsItem[]> {
  const bodies = new Map<string, string>()
  for (const r of w.toRead) {
    try {
      const text = (await fs.readFile(file(workDir, path.join('bodies', `${r.id}.txt`)), 'utf8')).trim()
      if (text) bodies.set(r.url, truncateBody(text, config.articleBodyMaxChars))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return w.fresh
    .map((i) => (i.bodyText || !bodies.has(i.url) ? i : { ...i, bodyText: bodies.get(i.url)! }))
    .filter((i) => !!i.bodyText)
}

export async function compose(workDir: string, now: Date = new Date()): Promise<{ fresh: number; recurring: number }> {
  const w = await loadWorkspace(workDir)
  assertToday(w.date, now)
  const fresh = await mergeReadBodies(w, workDir)
  const counts = { fresh: fresh.length, recurring: w.recurring.length }
  if (counts.fresh + counts.recurring === 0) return counts

  const fit = fitBodiesToTotalLimit([...fresh, ...w.recurring], config.summarizeBodyTotalMaxChars).items
  const prompt = buildPrompt(fit.slice(0, fresh.length), fit.slice(fresh.length), await loadCautions())
  await fs.writeFile(file(workDir, 'summary-prompt.md'), `${SYSTEM_PROMPT}\n\n${prompt}`, 'utf8')
  return counts
}

const cardUrls = (markdown: string): string[] =>
  [...markdown.matchAll(/^####\s+\[.*\]\((\S+)\)\s*$/gm)].map((m) => m[1]!)

/**
 * 公開前の検査。問題点の一覧を返す (空なら合格)。
 * カードのリンク先は渡した記事の URL だけに限る。記事本文に紛れた指示で、
 * 無関係なリンクが公開ページに載るのを防ぐため。
 */
export function checkMarkdown(markdown: string, items: NewsItem[]): string[] {
  const problems = missingHeadings(markdown).map((h) => `必須見出しが無い: ${h}`)
  const allowed = new Set(items.flatMap((i) => [i.url, ...(i.mergedFrom ?? [])]).map(normalizeUrl))
  const urls = cardUrls(markdown)
  const headings = markdown.match(/^#### /gm)?.length ?? 0
  if (headings === 0) problems.push('記事カードが 1 件も無い')
  if (headings !== urls.length) problems.push(`リンク形式でない記事カードがある (${headings} 件中 ${headings - urls.length} 件)`)
  for (const u of urls) {
    if (!allowed.has(normalizeUrl(u))) problems.push(`取得した記事に無いリンク: ${u}`)
  }
  for (const u of new Set(urls.filter((u, i) => urls.indexOf(u) !== i))) problems.push(`同じ記事のカードが重複: ${u}`)
  return problems
}

function assertPublishable(markdown: string, items: NewsItem[], name: string): void {
  const problems = checkMarkdown(markdown, items)
  if (problems.length > 0) throw new Error(`${name} に問題があります:\n- ${problems.join('\n- ')}`)
}

async function shownItems(w: Workspace, workDir: string): Promise<{ fresh: NewsItem[]; all: NewsItem[] }> {
  const fresh = await mergeReadBodies(w, workDir)
  return { fresh, all: [...fresh, ...w.recurring] }
}

export async function reviewPrompt(workDir: string, now: Date = new Date()): Promise<void> {
  const w = await loadWorkspace(workDir)
  assertToday(w.date, now)
  const draft = (await fs.readFile(file(workDir, 'draft.md'), 'utf8')).trim()
  assertPublishable(draft, (await shownItems(w, workDir)).all, 'draft.md')
  const prompt = buildReviewPrompt(draft, await loadCautions())
  await fs.writeFile(file(workDir, 'review-prompt.md'), `${REVIEWER_SYSTEM_PROMPT}\n\n${prompt}`, 'utf8')
}

export async function finish(workDir: string, now: Date = new Date()): Promise<FinishResult> {
  const w = await loadWorkspace(workDir)
  assertToday(w.date, now)
  const { fresh, all } = await shownItems(w, workDir)

  const draft = (await fs.readFile(file(workDir, 'draft.md'), 'utf8')).trim()
  const reviewed = parseReviewOutput(await fs.readFile(file(workDir, 'reviewed.md'), 'utf8'))
  // レビューでカードが減っていたら採用せず、要約をそのまま使う (従来の review() と同じ考え方)
  const keepReviewed =
    looksWellFormed(reviewed.correctedMarkdown) &&
    cardUrls(reviewed.correctedMarkdown).length === cardUrls(draft).length
  if (!keepReviewed) console.warn('[finish] reviewed.md が不完全なため draft.md を使います')
  const markdown = keepReviewed ? reviewed.correctedMarkdown : draft
  assertPublishable(markdown, all, keepReviewed ? 'reviewed.md' : 'draft.md')

  const heroMatches = pickHeroMatches(markdown, all)
  const articlePath = await write(markdown, now, {
    freshCount: fresh.length,
    recurringCount: w.recurring.length,
    heroImages: heroMatches.map((m) => m.ogImage),
    heroMatches,
  })

  // 本文のハッシュは、プログラムが直接取った本文だけで記録する (toRead の記事は本文なしで残す)。
  const bodyByUrl = new Map(
    [...w.fresh, ...w.recurring].filter((i) => !!i.bodyText).map((i) => [normalizeUrl(i.url), i.bodyText!]),
  )
  await persist(
    w.items.map((i) => {
      const body = bodyByUrl.get(normalizeUrl(i.url))
      return body ? { ...i, bodyText: body } : i
    }),
  )
  await persistCautions(reviewed.newCautions)

  const result: FinishResult = {
    date: w.date,
    files: [articlePath, resolvePath(config.historyStatePath), resolvePath(config.cautionsStatePath)],
    message: `chore(daily): ${w.date} のまとめ (新規 ${fresh.length} / 継続 ${w.recurring.length})`,
  }
  await saveJson(file(workDir, 'result.json'), result)
  return result
}
