import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { config } from './config.js'
import { pagesStatus, publish, resume } from './duetPublish.js'
import type { PublishDeps } from './duetPublish.js'
import { formatDate } from './writer.js'

const NOW = new Date()
const DATE = formatDate(NOW)
const BRANCH = `daily/${DATE}`
const ARTICLE = `docs/daily/${DATE}.md`

type World = { published: boolean; branchSha: string | null; changed: string[]; openPulls: number[]; mergeErrors: string[] }

function fake(world: Partial<World> = {}): { deps: PublishDeps; calls: string[]; world: World } {
  const w: World = {
    published: false,
    branchSha: null,
    changed: [ARTICLE, config.historyStatePath],
    openPulls: [],
    mergeErrors: [],
    ...world,
  }
  const calls: string[] = []
  const deps: PublishDeps = {
    now: () => NOW,
    sleep: async () => {},
    git: async (args) => {
      calls.push(`git ${args.join(' ')}`)
      if (args[0] === 'rev-parse' && !w.published) throw new Error('git rev-parse failed (1): ')
      if (args[0] === 'ls-remote') return w.branchSha ? `${w.branchSha}\trefs/heads/${BRANCH}\n` : ''
      if (args[0] === 'push') w.branchSha = 'sha1'
      if (args[0] === 'diff') return w.changed.join('\n')
      if (args[0] === 'log') return 'chore(daily): まとめ\n'
      return ''
    },
    gh: async (args) => {
      calls.push(`gh ${args.join(' ')}`)
      const line = args.join(' ')
      if (line.includes('--jq')) return 'owner\n'
      if (line.includes('/merge')) {
        const err = w.mergeErrors.shift()
        if (err) throw new Error(err)
        return '{"sha":"merged"}'
      }
      if (line.includes('POST')) return '{"number":7}'
      if (line.includes('/pulls')) return JSON.stringify(w.openPulls.map((number) => ({ number })))
      return ''
    },
  }
  return { deps, calls, world: w }
}

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'duet-publish-'))
  await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ date: DATE, files: [ARTICLE], message: 'chore(daily): まとめ' }))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

describe('publish', () => {
  it('push → PR → squash merge を行い、force push はしない', async () => {
    const { deps, calls } = fake()
    expect(await publish(dir, deps)).toEqual({ status: 'published', pr: 7, mergeSha: 'merged' })
    expect(calls.find((c) => c.startsWith('git push'))).toBe(`git push origin HEAD:refs/heads/${BRANCH}`)
    expect(calls.find((c) => c.includes('/merge'))).toContain('sha=sha1')
  })

  it('公開済み・作業中のブランチあり・dry-run では何も送らない', async () => {
    for (const [world, opts, status] of [
      [{ published: true }, {}, 'already-published'],
      [{ branchSha: 'other' }, {}, 'branch-exists'],
      [{}, { dryRun: true }, 'dry-run'],
    ] as const) {
      const { deps, calls } = fake(world)
      expect((await publish(dir, deps, opts)).status).toBe(status)
      expect(calls.some((c) => /^git (commit|push)|POST|PUT|DELETE/.test(c))).toBe(false)
    }
  })

  it('昨日の result.json は公開しない', async () => {
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify({ date: '2020-01-01', files: [], message: '' }))
    await expect(publish(dir, fake().deps)).rejects.toThrow('prepare からやり直してください')
  })
})

describe('resume', () => {
  it('開いている PR があれば作り直さずにマージする', async () => {
    const { deps, calls } = fake({ branchSha: 'sha1', openPulls: [5] })
    expect(await resume(deps)).toMatchObject({ status: 'published', pr: 5 })
    expect(calls.some((c) => c.includes('POST'))).toBe(false)
  })

  it('405 は待って再試行し、409 (ブランチの書き換え) は止める', async () => {
    expect(await resume(fake({ branchSha: 'sha1', mergeErrors: ['gh failed (1): HTTP 405'] }).deps)).toMatchObject({ status: 'published' })
    await expect(resume(fake({ branchSha: 'sha1', mergeErrors: ['gh failed (1): HTTP 409'] }).deps)).rejects.toThrow('409')
  })

  it('毎日の生成物以外が混ざったブランチは公開しない', async () => {
    await expect(resume(fake({ branchSha: 'sha1', changed: [ARTICLE, 'src/index.ts'] }).deps)).rejects.toThrow('src/index.ts')
    await expect(resume(fake({ branchSha: 'sha1', changed: ['state/seen.json'] }).deps)).rejects.toThrow('ありません')
  })

  it('再開するものが無い / 公開済みなら何もしない', async () => {
    expect(await resume(fake().deps)).toEqual({ status: 'nothing-to-resume' })
    expect(await resume(fake({ published: true, branchSha: 'sha1' }).deps)).toEqual({ status: 'already-published' })
  })
})

describe('pagesStatus', () => {
  const gh = (runs: unknown[]) => async () => JSON.stringify({ workflow_runs: runs })
  it('Pages の組み立て結果を読み取る', async () => {
    const name = 'pages build and deployment'
    expect(await pagesStatus('s', gh([]))).toBe('not-started')
    expect(await pagesStatus('s', gh([{ name, status: 'in_progress' }]))).toBe('pending')
    expect(await pagesStatus('s', gh([{ name, status: 'completed', conclusion: 'success' }]))).toBe('success')
    expect(await pagesStatus('s', gh([{ name, status: 'completed', conclusion: 'failure' }]))).toBe('failure')
  })
})
