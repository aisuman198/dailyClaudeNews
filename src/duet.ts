import path from 'node:path'
import { PROJECT_ROOT } from './config.js'
import { pagesStatus, publish, resume } from './duetPublish.js'
import type { PublishDeps } from './duetPublish.js'
import { compose, finish, prepare, reviewPrompt } from './duetSteps.js'
import { gh, git } from './git.js'
import { isPublishedOnMain } from './publishGuard.js'
import { redact } from './redact.js'
import { formatDate } from './writer.js'

// 使い方: npm run -s duet -- <prepare|compose|review|finish|publish [--dry-run]|resume|pages SHA>
// 最後の 1 行に結果を JSON で出す。失敗時は終了コード 1。

const WORK_DIR = path.join(PROJECT_ROOT, 'state', 'duet')
const deps: PublishDeps = { git, gh, now: () => new Date(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }

async function runPrepare(): Promise<unknown> {
  const date = formatDate(new Date())
  if (await isPublishedOnMain(date, git)) return { status: 'already-published', date }
  if ((await git(['ls-remote', '--heads', 'origin', `refs/heads/daily/${date}`])).trim()) {
    return { status: 'branch-exists', date }
  }
  const { fetchAllWithErrors } = await import('./fetcher.js')
  const { items, errors } = await fetchAllWithErrors()
  const w = await prepare(items, WORK_DIR)
  const ready = [...w.fresh, ...w.recurring].filter((i) => !!i.bodyText).length
  return { status: 'ready', date, fetched: items.length, withBody: ready, toRead: w.toRead.length, sourceErrors: errors }
}

async function main(argv: string[]): Promise<unknown> {
  const [step, arg] = argv
  switch (step) {
    case 'prepare':
      return runPrepare()
    case 'compose': {
      const counts = await compose(WORK_DIR)
      return { status: counts.fresh + counts.recurring === 0 ? 'no-news' : 'ready', ...counts }
    }
    case 'review':
      await reviewPrompt(WORK_DIR)
      return { status: 'ready' }
    case 'finish':
      return { status: 'ready', ...(await finish(WORK_DIR)) }
    case 'publish':
      return publish(WORK_DIR, deps, { dryRun: arg === '--dry-run' })
    case 'resume':
      return resume(deps)
    case 'pages':
      if (!arg) throw new Error('pages にはマージ後のコミット SHA が必要です')
      return { status: await pagesStatus(arg, gh) }
    default:
      throw new Error(`不明な手順: ${step ?? '(なし)'}`)
  }
}

main(process.argv.slice(2)).then(
  (result) => console.log(redact(JSON.stringify(result))),
  (err: unknown) => {
    console.error(redact(`失敗: ${err instanceof Error ? err.message : String(err)}`))
    process.exit(1)
  },
)
