import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { articleRepoPath, isPublishedOnMain, shouldSkipRun, type GitRunner } from './publishGuard.js'

let root: string
let other: string
let runner: string

const ID = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false']
const sh = (cwd: string, ...args: string[]): void => {
  execFileSync('git', [...ID, ...args], { cwd, stdio: 'ignore' })
}

// src/git.ts の exec と同じ形式のエラーを投げる
const git: GitRunner = async (args) => {
  const r = spawnSync('git', args, { cwd: runner, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${r.stderr.trim()}`)
  return r.stdout
}

function publishFromOtherMachine(dateStr: string): void {
  mkdirSync(path.join(other, 'docs/daily'), { recursive: true })
  writeFileSync(path.join(other, 'docs/daily', `${dateStr}.md`), '# news\n')
  sh(other, 'add', '.')
  sh(other, 'commit', '-m', dateStr)
  sh(other, 'push', 'origin', 'HEAD:main')
}

describe('publishGuard', () => {
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'dcn-guard-'))
    const remote = path.join(root, 'remote.git')
    other = path.join(root, 'other')
    runner = path.join(root, 'runner')
    sh(root, 'init', '--bare', '-b', 'main', remote)
    sh(root, 'init', '-b', 'main', other)
    sh(other, 'remote', 'add', 'origin', remote)
    publishFromOtherMachine('2027-01-01')
    sh(root, 'clone', remote, runner)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('記事のパスは docs/daily/<日付>.md になる', () => {
    expect(articleRepoPath('2027-01-02', 'docs/daily')).toBe('docs/daily/2027-01-02.md')
  })

  it('本日の記事がまだ無ければ公開済みとみなさない', async () => {
    expect(await isPublishedOnMain('2027-01-02', git)).toBe(false)
    expect(await shouldSkipRun('2027-01-02', git)).toBe(false)
  })

  it('実行中に別のマシンが公開した場合も検知する', async () => {
    expect(await isPublishedOnMain('2027-01-02', git)).toBe(false)
    publishFromOtherMachine('2027-01-02')
    expect(await isPublishedOnMain('2027-01-02', git)).toBe(true)
    expect(await shouldSkipRun('2027-01-02', git)).toBe(true)
  })

  it('確認できないときは「未公開」と決めつけず例外にする (push 直前の判定)', async () => {
    rmSync(path.join(root, 'remote.git'), { recursive: true, force: true })
    await expect(isPublishedOnMain('2027-01-02', git)).rejects.toThrow()
  })

  it('開始直後の判定は、確認できなくても実行を止めない', async () => {
    rmSync(path.join(root, 'remote.git'), { recursive: true, force: true })
    expect(await shouldSkipRun('2027-01-02', git)).toBe(false)
  })
})
