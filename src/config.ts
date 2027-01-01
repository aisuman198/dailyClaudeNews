import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = path.resolve(here, '..')

const env = (key: string, fallback: string): string => process.env[key] ?? fallback
const envNum = (key: string, fallback: number): number => {
  const v = process.env[key]
  if (v === undefined) return fallback
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export const config = {
  model: env('CLAUDE_MODEL', 'claude-sonnet-5-5'),
  fallbackModel: env('CLAUDE_FALLBACK_MODEL', 'claude-haiku-5-5'),
  reviewerModel: env('REVIEWER_MODEL', 'claude-sonnet-5-5'),
  // authCheck は 'ping' を投げて OAuth が生きているかを見るだけで、出力品質を使わないため
  // 最小コストのモデルでよい。認証はアカウント単位なので、プローブのモデルが summarize 本番と
  // 違っても OAuth 失効は検出できる。ただし「本番モデル ID 自体が無効」なケースはこのプローブ
  // では検出できない (トレードオフ)。
  authCheckModel: env('AUTH_CHECK_MODEL', 'claude-haiku-5-5'),
  reviewEnabled: env('REVIEW_ENABLED', 'true').toLowerCase() === 'true',
  claudeTimeoutMs: envNum('CLAUDE_TIMEOUT_MS', 1_800_000),
  // summarize の出力が不完全 (先頭欠落など) だったときに何回まで呼び直すか。
  summarizeMaxAttempts: envNum('SUMMARIZE_MAX_ATTEMPTS', 2),
  // 1記事あたりの本文 (bodyText) 上限。ここで削られた分は要約に載らないため、
  // 実際の記事が丸ごと入る長さを取る (Qiita の解説記事 5,000〜7,000 文字 /
  // Anthropic の発表記事 16,500 文字)。
  articleBodyMaxChars: envNum('ARTICLE_BODY_MAX_CHARS', 20_000),
  // summarize プロンプトに載せる本文の合計上限。記事数が多い日に
  // プロンプトがコンテキスト長を超えて summarize ごと落ちるのを防ぐ。
  summarizeBodyTotalMaxChars: envNum('SUMMARIZE_BODY_TOTAL_MAX_CHARS', 150_000),
  // パイプライン開始前の認証プリフライト用の短いタイムアウト。
  authCheckTimeoutMs: envNum('AUTH_CHECK_TIMEOUT_MS', 120_000),

  anthropicSitemap: env('ANTHROPIC_SITEMAP', 'https://www.anthropic.com/sitemap.xml'),
  anthropicLookbackDays: envNum('ANTHROPIC_LOOKBACK_DAYS', 7),
  anthropicMaxItems: envNum('ANTHROPIC_MAX_ITEMS', 15),
  hnTopStoriesApi: env('HN_TOP_STORIES_API', 'https://hacker-news.firebaseio.com/v0/topstories.json'),
  hnItemApi: env('HN_ITEM_API', 'https://hacker-news.firebaseio.com/v0/item'),
  hnMaxItems: envNum('HN_MAX_ITEMS', 100),
  zennTopics: env('ZENN_TOPICS', 'claudecode,claude,anthropic,codex').split(',').map((s) => s.trim()).filter(Boolean),
  zennMaxItems: envNum('ZENN_MAX_ITEMS', 6),
  qiitaTags: env('QIITA_TAGS', 'anthropic,claude,codex').split(',').map((s) => s.trim()).filter(Boolean),
  qiitaMaxItems: envNum('QIITA_MAX_ITEMS', 6),
  // OpenAI 公式ニュース (RSS)。OPENAI_KEYWORDS に一致する記事だけを取り込む (既定は Codex 関連のみ)。
  openaiRss: env('OPENAI_RSS', 'https://openai.com/news/rss.xml'),
  openaiLookbackDays: envNum('OPENAI_LOOKBACK_DAYS', 7),
  openaiMaxItems: envNum('OPENAI_MAX_ITEMS', 5),
  openaiKeywords: env('OPENAI_KEYWORDS', 'Codex')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  hnKeywords: env('HN_KEYWORDS', 'Claude,Anthropic,Codex,AI,LLM,GPT,Gemini')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),

  outputDir: env('OUTPUT_DIR', 'docs/daily'),
  // 優先フィルタ: Anthropic/Codex 関連を抽出。閾値以下なら他記事で補充
  priorityKeywords: env('PRIORITY_KEYWORDS', 'Anthropic,Claude,Codex')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  priorityMinNoPad: envNum('PRIORITY_MIN_NO_PAD', 5),
  priorityPadTarget: envNum('PRIORITY_PAD_TARGET', 10),
  dedupTitleSimilarity: envNum('DEDUP_TITLE_SIMILARITY', 0.85),
  historyRetentionDays: envNum('HISTORY_RETENTION_DAYS', 14),
  historyStatePath: env('HISTORY_STATE_PATH', 'state/seen.json'),
  // 継続話題のうち、bodyText のハッシュが前回観測時と同一なら出力対象から除外する。
  // 新情報（本文の更新・追記）があった場合のみ継続話題として残す。
  recurringDropUnchanged: env('RECURRING_DROP_UNCHANGED', 'true').toLowerCase() === 'true',
  cautionsStatePath: env('CAUTIONS_STATE_PATH', 'state/cautions.json'),

  errorIssueRepo: env('ERROR_ISSUE_REPO', 'aisuman198/dailyClaudeNews'),
  macosNotification: env('MACOS_NOTIFICATION', 'true').toLowerCase() === 'true',

  // === Discord 通知 ===
  // エラーと記事共有で投稿先チャンネルを分けるため、Webhook URL も別々に持つ。
  // 未設定なら該当の通知だけがスキップされる（パイプラインは落とさない）。
  discordNotification: env('DISCORD_NOTIFICATION', 'true').toLowerCase() === 'true',
  discordErrorWebhookUrl: env('DISCORD_ERROR_WEBHOOK_URL', ''),
  discordNewsWebhookUrl: env('DISCORD_NEWS_WEBHOOK_URL', ''),
  discordTimeoutMs: envNum('DISCORD_TIMEOUT_MS', 15_000),
  verbose: env('VERBOSE', 'false').toLowerCase() === 'true',
  skipGitPush: env('SKIP_GIT_PUSH', 'false').toLowerCase() === 'true',
  // 本日の記事が既に origin/main にあっても作り直して公開する (手動での再生成用)。
  forceRun: env('FORCE_RUN', 'false').toLowerCase() === 'true',
  // マージ後に GitHub Pages のビルドを明示的に依頼する。GitHub Actions の GITHUB_TOKEN で
  // 行ったマージでは Pages のビルドが自動で始まらないため、クラウド実行時だけ true にする。
  requestPagesBuild: env('REQUEST_PAGES_BUILD', 'false').toLowerCase() === 'true',
  saveDraft: env('SAVE_DRAFT', 'false').toLowerCase() === 'true',
  e2eMaxArticles: envNum('E2E_MAX_ARTICLES', 0),

  // verify-deploy フェーズ: push 後に GitHub Pages 上で記事が公開されたか確認
  pagesBaseUrl: env('PAGES_BASE_URL', 'https://aisuman198.github.io/dailyClaudeNews'),
  verifyDeploymentEnabled: env('VERIFY_DEPLOYMENT_ENABLED', 'true').toLowerCase() === 'true',
  // Jekyll の最初のビルド完了まで待つ初期待機 (ms)
  verifyDeploymentInitialDelayMs: envNum('VERIFY_DEPLOYMENT_INITIAL_DELAY_MS', 60_000),
  // ポーリング間隔 (ms)
  verifyDeploymentIntervalMs: envNum('VERIFY_DEPLOYMENT_INTERVAL_MS', 30_000),
  // 最大待機時間 (ms) — これを超えても出ない場合は失敗扱い
  verifyDeploymentTimeoutMs: envNum('VERIFY_DEPLOYMENT_TIMEOUT_MS', 600_000),
} as const

export const resolvePath = (relativeOrAbsolute: string): string =>
  path.isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : path.join(PROJECT_ROOT, relativeOrAbsolute)
