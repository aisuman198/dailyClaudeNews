import { promises as fs } from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import type { FinishResult } from './duetSteps.js'
import { articleRepoPath, isPublishedOnMain } from './publishGuard.js'
import { redact } from './redact.js'
import { formatDate } from './writer.js'

// Duet からの公開。Duet の GitHub 接続では `gh pr ...` (GraphQL) が使えないため、
// 既存の commitAndPush と同じ流れ (daily ブランチ → PR → squash merge) を REST で行う。
//
// force push はしない。同じ日のブランチが既にあるときは、別の実行が公開の途中か、
// 前回が途中で止まったかのどちらかなので、上書きせず resume で続きから公開する。

export type Run = (args: string[], timeoutMs?: number) => Promise<string>
export type PublishDeps = { git: Run; gh: Run; sleep: (ms: number) => Promise<void>; now: () => Date }

export type PublishStatus =
  | { status: 'published'; pr: number; mergeSha: string }
  | { status: 'already-published' }
  | { status: 'branch-exists'; branch: string }
  | { status: 'nothing-to-resume' }
  | { status: 'dry-run'; branch: string; files: string[]; message: string }

type Pull = { number: number; title: string }

const MERGE_ATTEMPTS = 5
const MERGE_RETRY_MS = 5_000
const REPO = 'repos/{owner}/{repo}'

const branchName = (date: string): string => `daily/${date}`

async function remoteSha(branch: string, git: Run): Promise<string | null> {
  const out = (await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])).trim()
  return out ? out.split(/\s+/)[0]! : null
}

export async function publish(
  workDir: string,
  deps: PublishDeps,
  opts: { dryRun?: boolean } = {},
): Promise<PublishStatus> {
  const { git, now } = deps
  const result = JSON.parse(await fs.readFile(path.join(workDir, 'result.json'), 'utf8')) as FinishResult
  if (result.date !== formatDate(now())) {
    throw new Error(`result.json は ${result.date} のものです。prepare からやり直してください`)
  }
  if (await isPublishedOnMain(result.date, git)) return { status: 'already-published' }

  const branch = branchName(result.date)
  if (await remoteSha(branch, git)) return { status: 'branch-exists', branch }

  // main に無いコミットの上で公開すると、開発途中の変更まで一緒に出てしまう。
  try {
    await git(['merge-base', '--is-ancestor', 'HEAD', 'origin/main'])
  } catch {
    throw new Error('main に無いコミットの上で実行されています。main を checkout した状態からやり直してください')
  }
  const message = redact(result.message)
  if (opts.dryRun) return { status: 'dry-run', branch, files: result.files, message }

  await git(['add', '--', ...result.files])
  await git(['commit', '-m', message, '--', ...result.files])
  await git(['push', 'origin', `HEAD:refs/heads/${branch}`], 120_000)
  return resume(deps)
}

/** push 済みの daily ブランチから、PR 作成とマージを続ける。途中で止まった回の再開にも使う。 */
export async function resume(deps: PublishDeps): Promise<PublishStatus> {
  const { git, gh, sleep, now } = deps
  const date = formatDate(now())
  const branch = branchName(date)
  if (await isPublishedOnMain(date, git)) return { status: 'already-published' }

  const sha = await remoteSha(branch, git)
  if (!sha) return { status: 'nothing-to-resume' }
  await git(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`])
  await assertOnlyDailyFiles(date, sha, git)

  const head = (await gh(['api', REPO, '--jq', '.owner.login'])).trim()
  const open = JSON.parse(
    await gh(['api', '--method', 'GET', `${REPO}/pulls`, '-f', 'state=open', '-f', 'base=main', '-f', `head=${head}:${branch}`]),
  ) as Pull[]
  const title = redact((await git(['log', '-1', '--format=%s', sha])).trim())
  const pr =
    open[0] ??
    (JSON.parse(
      await gh([
        'api', '--method', 'POST', `${REPO}/pulls`,
        '-f', `title=${title}`, '-f', 'base=main', '-f', `head=${branch}`,
        '-f', `body=${title}\n\n自動生成 PR (${branch})。Duet の毎日の実行が作成し、squash merge します。`,
      ]),
    ) as Pull)

  const mergeSha = await merge(pr.number, sha, title, gh, sleep)
  // ブランチが残っても公開には影響しない (翌日は別名になる)
  await gh(['api', '--method', 'DELETE', `${REPO}/git/refs/heads/${branch}`]).catch((err: Error) =>
    console.warn(redact(`ブランチ ${branch} の削除に失敗 (公開は完了): ${err.message}`)),
  )
  return { status: 'published', pr: pr.number, mergeSha }
}

// 再開時に、毎日の生成物以外が混ざったブランチを公開しないための検査。
async function assertOnlyDailyFiles(date: string, sha: string, git: Run): Promise<void> {
  const article = articleRepoPath(date)
  const allowed = new Set([article, config.historyStatePath, config.cautionsStatePath])
  const changed = (await git(['diff', '--name-only', `origin/main...${sha}`])).split('\n').filter(Boolean)
  const unexpected = changed.filter((f) => !allowed.has(f))
  if (unexpected.length > 0) throw new Error(`daily ブランチに想定外の変更があります: ${unexpected.join(', ')}`)
  if (!changed.includes(article)) throw new Error(`daily ブランチに本日の記事 (${article}) がありません`)
}

// PR 作成直後は GitHub 側の判定が終わっておらず 405 になることがあるため、少し待って再試行する。
// sha を渡すので、途中で別の実行がブランチを書き換えた場合はマージされない (409)。
async function merge(pr: number, sha: string, title: string, gh: Run, sleep: PublishDeps['sleep']): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const out = await gh([
        'api', '--method', 'PUT', `${REPO}/pulls/${pr}/merge`,
        '-f', 'merge_method=squash', '-f', `sha=${sha}`, '-f', `commit_title=${title} (#${pr})`,
      ])
      return (JSON.parse(out) as { sha: string }).sha
    } catch (err) {
      if (attempt >= MERGE_ATTEMPTS || !/HTTP 405/.test((err as Error).message)) throw err
      await sleep(MERGE_RETRY_MS)
    }
  }
}

export type PagesStatus = 'success' | 'failure' | 'pending' | 'not-started'

type WorkflowRun = { name?: string; status?: string; conclusion?: string | null }

/** マージ後のコミットに対する GitHub Pages の組み立て結果を見る (公開サイトへの通信は不要)。 */
export async function pagesStatus(mergeSha: string, gh: Run): Promise<PagesStatus> {
  const out = await gh(['api', '--method', 'GET', `${REPO}/actions/runs`, '-f', `head_sha=${mergeSha}`])
  const runs = (JSON.parse(out) as { workflow_runs: WorkflowRun[] }).workflow_runs
  const run = runs.find((r) => r.name === 'pages build and deployment')
  if (!run) return 'not-started'
  if (run.status !== 'completed') return 'pending'
  return run.conclusion === 'success' ? 'success' : 'failure'
}
