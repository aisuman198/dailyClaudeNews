import path from 'node:path'
import { PROJECT_ROOT, config } from './config.js'
import { redact } from './redact.js'

// 二重公開の防止:
// Mac (launchd) とクラウド (GitHub Actions) の両方が同じ日に動いても、
// 先に公開した方だけが有効になるよう、本日の記事が origin/main に
// 既にあるかを確認する。判定は「開始直後」と「push 直前」の 2 回行う。

export type GitRunner = (args: string[]) => Promise<string>

// リポジトリルートからの相対パス (git の <rev>:<path> 表記用。区切りは常に /)
export function articleRepoPath(dateStr: string, outputDir: string = config.outputDir): string {
  const abs = path.isAbsolute(outputDir) ? outputDir : path.join(PROJECT_ROOT, outputDir)
  return path.relative(PROJECT_ROOT, path.join(abs, `${dateStr}.md`)).split(path.sep).join('/')
}

// 本日の記事が origin/main に存在するか。
// 「存在しない」と「確認できなかった」を混同すると二重公開につながるため、
// fetch の失敗や想定外の git エラーは false にせず例外のまま呼び出し側へ返す。
export async function isPublishedOnMain(dateStr: string, git: GitRunner): Promise<boolean> {
  await git(['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'])
  try {
    await git(['rev-parse', '--verify', '--quiet', `origin/main:${articleRepoPath(dateStr)}`])
    return true
  } catch (err) {
    // rev-parse --verify --quiet は対象が無いとき終了コード 1 を返す (src/git.ts の exec 参照)
    if (/failed \(1\)/.test((err as Error).message)) return false
    throw err
  }
}

// 開始直後の判定。ここで確認できなくても push 直前にもう一度確認するので、
// 一時的な通信エラーでは止めずに続行する。
export async function shouldSkipRun(dateStr: string, git: GitRunner): Promise<boolean> {
  if (config.skipGitPush || config.forceRun) return false
  try {
    return await isPublishedOnMain(dateStr, git)
  } catch (err) {
    console.warn(redact(`公開済みかの確認に失敗（続行し、push 直前に再確認します）: ${(err as Error).message}`))
    return false
  }
}
