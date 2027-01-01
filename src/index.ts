import { enrichWithBodies } from './articleFetcher.js'
import { checkClaudeAuth } from './authCheck.js'
import { loadCautions, persistCautions } from './cautionStore.js'
import { config } from './config.js'
import { dedupe, normalizeUrl } from './deduper.js'
import { fetchAll } from './fetcher.js'
import { buildVerifyUrl, verifyDeployment } from './deploymentVerifier.js'
import { notifyDiscordSuccess } from './discord.js'
import { commitAndPush, git, requestPagesBuild } from './git.js'
import { pickHeroImages, pickHeroMatches } from './heroMatcher.js'
import { dropUnchangedRecurring, loadSeen, persist, split } from './historyFilter.js'
import { notifyFailure } from './notifier.js'
import { prioritizeAndPad } from './priorityFilter.js'
import { isPublishedOnMain, shouldSkipRun } from './publishGuard.js'
import { redact } from './redact.js'
import { review } from './reviewer.js'
import { summarize } from './summarizer.js'
import type { Phase } from './types.js'
import { formatDate, write } from './writer.js'

// パブリック出力 sink (ログ): 必ず redact を通す。
// ルールは ~/.claude/CLAUDE.md / 実装は ~/.claude/scripts/redact.cjs 参照。
function log(phase: Phase, message: string): void {
  console.log(redact(`[${new Date().toISOString()}] [${phase}] ${message}`))
}

async function main(): Promise<void> {
  const phase: { current: Phase } = { current: 'init' }
  try {
    // 二重公開の防止: Mac とクラウドのどちらかが本日分を公開済みなら、何もせず正常終了する。
    const startDate = formatDate(new Date())
    if (await shouldSkipRun(startDate, git)) {
      log(phase.current, `${startDate} の記事は公開済みのため終了 (作り直す場合は FORCE_RUN=true)`)
      return
    }

    // 認証プリフライト: 高コストな fetch/enrich/summarize に入る前に claude が
    // 実際に認証できるか確認する。失効していたら早期に投げ、notifier 経由で
    // 「要再ログイン」issue + macOS 通知を出してパイプラインの空振りを防ぐ。
    phase.current = 'auth-check'
    log(phase.current, 'claude 認証を事前確認')
    const auth = await checkClaudeAuth()
    if (auth.ok) {
      log(phase.current, 'OK')
    } else if (auth.isAuth) {
      throw new Error(`claude 認証に失敗しました。再ログインが必要です (claude auth login): ${auth.detail}`)
    } else {
      // 認証以外の一時的失敗 (タイムアウト等) で本処理まで止めない。後続で本当に
      // 失敗すれば既存のフェーズ別ハンドリングが拾う。
      log(phase.current, `認証プローブ失敗だが認証エラーではないため続行: ${auth.detail.slice(0, 200)}`)
    }

    phase.current = 'fetch'
    log(phase.current, '開始')
    const raw = await fetchAll()
    log(phase.current, `取得 ${raw.length} 件`)

    phase.current = 'dedupe'
    const deduped = dedupe(raw)
    log(phase.current, `${raw.length} → ${deduped.length} 件（同run内重複排除後）`)

    phase.current = 'prioritize'
    const { items, stats } = prioritizeAndPad(deduped)
    log(
      phase.current,
      `優先 ${stats.priorityCount} 件 / 補充 ${stats.paddedCount} 件 / 計 ${stats.total} 件 (キーワード: ${config.priorityKeywords.join(',')})`,
    )

    phase.current = 'history-filter'
    const seen = await loadSeen()
    let { fresh, recurring } = split(items, seen)
    log(phase.current, `新規 ${fresh.length} 件 / 継続 ${recurring.length} 件 (履歴 ${seen.length} 件)`)

    if (config.e2eMaxArticles > 0) {
      const maxFresh = Math.min(fresh.length, Math.ceil(config.e2eMaxArticles / 2))
      const maxRecurring = config.e2eMaxArticles - maxFresh
      fresh = fresh.slice(0, maxFresh)
      recurring = recurring.slice(0, maxRecurring)
      log(phase.current, `E2E_MAX_ARTICLES=${config.e2eMaxArticles} のため 新規 ${fresh.length} 件 / 継続 ${recurring.length} 件 に縮小`)
    }

    phase.current = 'enrich-bodies'
    const [freshAll, recurringAll] = await Promise.all([
      enrichWithBodies(fresh),
      enrichWithBodies(recurring),
    ])
    // 本文取得に失敗した記事はリトライ後も bodyText 未設定。これらは表示しない (記事カードを出さない)。
    const freshEnriched = freshAll.filter((it) => !!it.bodyText)
    let recurringEnriched = recurringAll.filter((it) => !!it.bodyText)
    const droppedFresh = freshAll.length - freshEnriched.length
    const droppedRecurring = recurringAll.length - recurringEnriched.length
    if (droppedFresh + droppedRecurring > 0) {
      log(
        phase.current,
        `本文取得失敗で除外: 新規 ${droppedFresh} / 継続 ${droppedRecurring} 件 (残 新規 ${freshEnriched.length} / 継続 ${recurringEnriched.length})`,
      )
    }

    // 継続話題のうち、bodyText が前回観測時と同一のもの (新情報なし) を除外する。
    // RECURRING_DROP_UNCHANGED=false で無効化可能。
    if (config.recurringDropUnchanged) {
      const beforeCount = recurringEnriched.length
      const { kept, dropped } = dropUnchangedRecurring(recurringEnriched, seen)
      recurringEnriched = kept
      const changedCount = recurringEnriched.filter((it) => it.bodyChanged).length
      log(
        phase.current,
        `継続話題: 本文無変化のため ${dropped.length} 件除外 (残 ${recurringEnriched.length}/${beforeCount} 件、うち本文更新 ${changedCount} 件)`,
      )
    }

    phase.current = 'summarize'
    const today = new Date()
    const knownCautions = await loadCautions()
    log(phase.current, `claude (${config.model}) 呼び出し / 既知の注意 ${knownCautions.length} 件`)
    const { markdown: draftMarkdown, modelUsed } = await summarize(
      freshEnriched,
      recurringEnriched,
      knownCautions,
    )

    // draft は常時保存（診断用。state/draft-*.md は .gitignore で除外済み）
    {
      const { promises: fs } = await import('node:fs')
      const path = await import('node:path')
      const draftPath = path.join('state', `draft-${formatDate(today)}.md`)
      await fs.writeFile(draftPath, draftMarkdown, 'utf8')
      log(phase.current, `draft 保存: ${draftPath}`)
    }

    phase.current = 'review'
    log(phase.current, `claude (${config.reviewerModel}) でレビュー`)
    const { correctedMarkdown, newCautions } = await review(draftMarkdown, knownCautions)
    log(phase.current, `レビュー完了 / 新規注意 ${newCautions.length} 件`)

    phase.current = 'pick-hero'
    // enrich-bodies で og:image も同時に取得済み。
    // ハイライト 3 本に対応する記事のスコアマッチで上位 3 URL を選ぶ。
    const allEnriched = [...freshEnriched, ...recurringEnriched]
    // hero_matches: highlight ↔ 記事 の対応を単一の真実として確定する (案A)。
    // hero_images は heroMatches から導出し、後方互換のため引き続き出力する。
    const heroMatches = pickHeroMatches(correctedMarkdown, allEnriched)
    const heroImages = heroMatches.map((m) => m.ogImage)
    const heroResolved = heroImages.filter((u) => u !== null).length
    log(phase.current, `ヒーロー対応 ${heroMatches.length} 件 / 画像 ${heroResolved} 件 解決`)

    phase.current = 'write'
    const filePath = await write(correctedMarkdown, today, {
      // 実際に表示される件数 (本文取得失敗で除外したものは含まない)
      freshCount: freshEnriched.length,
      recurringCount: recurringEnriched.length,
      heroImages,
      heroMatches,
    })
    log(phase.current, `書き込み: ${filePath}`)

    phase.current = 'persist-history'
    // items は prioritize 直後の配列で bodyText 未取得。enrich で得た本文を URL で
    // 突き合わせて付与し、seen.json に bodyHash を書き込めるようにする。
    // (e2e 切り詰めで脱落した items は bodyText 無しのまま渡るが、URL は seen 入りする)
    const bodyByUrl = new Map<string, string>()
    for (const it of [...freshAll, ...recurringAll]) {
      if (it.bodyText) bodyByUrl.set(normalizeUrl(it.url), it.bodyText)
    }
    const itemsForPersist = items.map((it) => {
      const body = bodyByUrl.get(normalizeUrl(it.url))
      return body ? { ...it, bodyText: body } : it
    })
    await persist(itemsForPersist)
    log(phase.current, '履歴を更新')

    phase.current = 'persist-cautions'
    const allCautions = await persistCautions(newCautions)
    log(phase.current, `累計注意リスト ${allCautions.length} 件`)

    phase.current = 'git'
    const dateStr = formatDate(today)
    if (config.skipGitPush) {
      log(phase.current, 'SKIP_GIT_PUSH=true のため git push をスキップ')
    } else {
      // 生成中に別のマシンが公開した場合に備え、push の直前にもう一度確認する。
      if (!config.forceRun && (await isPublishedOnMain(dateStr, git))) {
        log(phase.current, `${dateStr} の記事は別の実行が公開済みのため、push と通知をせず終了`)
        return
      }
      await commitAndPush(
        [filePath, config.historyStatePath, config.cautionsStatePath],
        `chore(daily): ${dateStr} のまとめ (新規 ${freshEnriched.length} / 継続 ${recurringEnriched.length})`,
      )
      log(phase.current, 'push 完了')
      if (config.requestPagesBuild) {
        try {
          await requestPagesBuild()
          log(phase.current, 'GitHub Pages のビルドを依頼')
        } catch (err) {
          // 依頼に失敗しても公開できている可能性があるため、判定は verify-deploy に任せる。
          log(phase.current, `GitHub Pages のビルド依頼に失敗 (続行): ${(err as Error).message}`)
        }
      }
    }

    phase.current = 'verify-deploy'
    if (config.skipGitPush) {
      log(phase.current, 'SKIP_GIT_PUSH=true のため公開確認もスキップ')
    } else if (!config.verifyDeploymentEnabled) {
      log(phase.current, 'VERIFY_DEPLOYMENT_ENABLED=false のためスキップ')
    } else {
      log(phase.current, `${config.pagesBaseUrl}/daily/${dateStr}.html の公開を確認`)
      await verifyDeployment(dateStr)
      log(phase.current, 'OK')
    }

    phase.current = 'notify'
    if (config.skipGitPush) {
      // push していない = 公開 URL が存在しないので、共有しても踏めない。
      log(phase.current, 'SKIP_GIT_PUSH=true のため Discord への記事共有をスキップ')
    } else {
      const articleUrl = buildVerifyUrl(dateStr)
      const discord = await notifyDiscordSuccess({
        date: dateStr,
        articleUrl,
        freshCount: freshEnriched.length,
        recurringCount: recurringEnriched.length,
      })
      // 通知の失敗で実行全体を失敗扱いにはしない（記事の公開自体は成功しているため）。
      log(
        phase.current,
        discord.ok
          ? `Discord (news) に記事を共有: ${articleUrl}`
          : `Discord (news) 投稿スキップ/失敗: ${discord.reason}`,
      )
    }

    console.log(redact(`完了: ${filePath} (model: ${modelUsed})`))
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err))
    console.error(redact(`[${phase.current}] 失敗: ${e.message}`))
    if (e.stack) console.error(redact(e.stack))
    try {
      await notifyFailure(e, { phase: phase.current })
    } catch (notifyErr) {
      console.error(redact(`通知も失敗: ${(notifyErr as Error).message}`))
    }
    process.exit(1)
  }
}

main()
