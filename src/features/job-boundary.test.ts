import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandOf, decideContextRotation, hardLimitPct, isHeavyPrompt, jobInProgress, reachedExactPct, type JobState } from './job-boundary.js'

const M = 1_000_000
const idle: JobState = { inProgress: false, why: null }
const busy: JobState = { inProgress: true, why: 'uncommitted changes' }

/** 20% limit, 15% grace (hard limit 23%), heavy commands rotate from 85% of the limit (17%). */
function decide(contextSize: number, opts: { job?: JobState; heavy?: boolean; grace?: number; heavyAt?: number; block?: number } = {}) {
  let asked = 0
  const d = decideContextRotation({
    contextSize,
    limit: M,
    blockPct: opts.block ?? 20,
    graceOverPct: opts.grace ?? 15,
    heavyAtPct: opts.heavyAt ?? 85,
    heavy: opts.heavy ?? false,
    job: () => { asked++; return opts.job ?? idle },
  })
  return { ...d, asked }
}

describe('hardLimitPct', () => {
  it('is the limit plus the grace band', () => {
    expect(hardLimitPct(20, 15)).toBe(23)
    expect(hardLimitPct(20, 5)).toBe(21)
    expect(hardLimitPct(30, 10)).toBe(33)
  })
  it('is the limit itself with no band, and 0 when rotation is off', () => {
    expect(hardLimitPct(20, 0)).toBe(20)
    expect(hardLimitPct(20, -5)).toBe(20)
    expect(hardLimitPct(0, 15)).toBe(0)
  })
})

describe('reachedExactPct', () => {
  it('does not round up: 22.5% has not reached a 23% hard limit', () => {
    expect(reachedExactPct(225_000, M, 23)).toBe(false)
    expect(reachedExactPct(229_999, M, 23)).toBe(false)
    expect(reachedExactPct(230_000, M, 23)).toBe(true)
    expect(reachedExactPct(46_000, 200_000, 23)).toBe(true)
    expect(reachedExactPct(230_000, 0, 23)).toBe(false)
  })
})

describe('decideContextRotation', () => {
  it('passes a prompt under the limit without looking at the repo', () => {
    const d = decide(150_000, { job: busy })
    expect([d.rotate, d.reason, d.asked]).toEqual([false, 'below-limit', 0])
  })

  it('past the limit, lets a prompt through while a job is in progress', () => {
    for (const size of [200_000, 215_000, 229_999]) {
      const d = decide(size, { job: busy })
      expect([size, d.rotate, d.reason]).toEqual([size, false, 'job-in-progress'])
      expect(d.job).toEqual(busy)
      expect(d.hardPct).toBe(23)
    }
  })

  it('past the limit, rotates at the first prompt sent with no job in progress', () => {
    for (const size of [200_000, 215_000, 229_999]) {
      const d = decide(size, { job: idle })
      expect([size, d.rotate, d.reason]).toEqual([size, true, 'limit'])
    }
  })

  it('at the hard limit rotates whatever is in progress, without looking at the repo', () => {
    for (const size of [230_000, 300_000]) {
      const d = decide(size, { job: busy })
      expect([size, d.rotate, d.reason, d.asked]).toEqual([size, true, 'hard-limit', 0])
    }
  })

  it('with no grace band behaves as before: rotates at the limit, job or not', () => {
    const d = decide(200_000, { job: busy, grace: 0 })
    expect([d.rotate, d.reason, d.asked]).toEqual([true, 'limit', 0])
    expect(decide(189_000, { job: busy, grace: 0 }).rotate).toBe(false)
    // The limit rounds the way exceedsContextPct does: 19.5% counts as 20%.
    expect(decide(195_000, { job: idle, grace: 0 }).rotate).toBe(true)
    expect(decide(194_999, { job: idle, grace: 0 }).rotate).toBe(false)
  })

  it('is off when contextBlockPct is 0', () => {
    const d = decide(900_000, { block: 0, job: idle, heavy: true })
    expect([d.rotate, d.reason, d.asked]).toEqual([false, 'off', 0])
  })

  it('rotates early for a heavy command close to the limit when no job is in progress', () => {
    const d = decide(170_000, { heavy: true, job: idle })
    expect([d.rotate, d.reason]).toEqual([true, 'heavy-job'])
    expect(decide(169_999, { heavy: true, job: idle }).rotate).toBe(false)
  })

  it('never rotates early in the middle of a job, heavy command or not', () => {
    const d = decide(185_000, { heavy: true, job: busy })
    expect([d.rotate, d.reason]).toEqual([false, 'below-limit'])
    const inBand = decide(210_000, { heavy: true, job: busy })
    expect([inBand.rotate, inBand.reason]).toEqual([false, 'job-in-progress'])
  })

  it('an ordinary prompt close to the limit passes', () => {
    const d = decide(185_000, { heavy: false, job: idle })
    expect([d.rotate, d.asked]).toEqual([false, 0])
  })

  it('early rotation is off when heavyAtPct is 0', () => {
    expect(decide(190_000, { heavy: true, job: idle, heavyAt: 0 }).rotate).toBe(false)
  })

  it('uses the model window it is given', () => {
    const d = decideContextRotation({ contextSize: 41_000, limit: 200_000, blockPct: 20, graceOverPct: 15,
      heavyAtPct: 0, heavy: false, job: () => busy })
    expect([d.rotate, d.reason]).toEqual([false, 'job-in-progress'])   // 20.5% of 200k
  })
})

describe('heavy commands', () => {
  it('reads the command a prompt starts with', () => {
    expect(commandOf('/app-audit IOPManager, stores PHI')).toBe('app-audit')
    expect(commandOf('  /Refactor-UI')).toBe('refactor-ui')
    expect(commandOf('/codex:rescue fix it')).toBe('rescue')
    expect(commandOf('please run /app-audit')).toBeNull()
    expect(commandOf('fix the bug')).toBeNull()
    expect(commandOf('')).toBeNull()
    expect(commandOf(null)).toBeNull()
  })
  it('matches the configured list, with or without the slash', () => {
    const list = ['app-audit', '/refactor', 'CGR']
    expect(isHeavyPrompt('/app-audit x', list)).toBe(true)
    expect(isHeavyPrompt('/refactor', list)).toBe(true)
    expect(isHeavyPrompt('/cgr --fable review', list)).toBe(true)
    expect(isHeavyPrompt('/refactor-ui', list)).toBe(false)
    expect(isHeavyPrompt('/wrap', list)).toBe(false)
    expect(isHeavyPrompt('refactor the parser', list)).toBe(false)
    expect(isHeavyPrompt('/app-audit', [])).toBe(false)
    expect(isHeavyPrompt('/app-audit', undefined)).toBe(false)
  })
})

describe('jobInProgress', () => {
  let dir: string
  let repo: string
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', ...args], { stdio: 'pipe' })

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clauditor-job-'))
    repo = join(dir, 'repo')
    execFileSync('git', ['init', '-q', '-b', 'main', repo])
    writeFileSync(join(repo, 'a.txt'), 'one\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'first')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function addRemoteAndPush() {
    const bare = join(dir, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', bare])
    git(repo, 'remote', 'add', 'origin', bare)
    git(repo, 'push', '-q', '-u', 'origin', 'main')
  }

  it('a clean repo with everything pushed has no job in progress', () => {
    addRemoteAndPush()
    expect(jobInProgress(repo)).toEqual({ inProgress: false, why: null })
  })

  it('a modified file is a job in progress', () => {
    addRemoteAndPush()
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    expect(jobInProgress(repo)).toEqual({ inProgress: true, why: 'uncommitted changes' })
  })

  it('a new untracked file is a job in progress', () => {
    addRemoteAndPush()
    writeFileSync(join(repo, 'new.txt'), 'x\n')
    expect(jobInProgress(repo)).toEqual({ inProgress: true, why: 'uncommitted changes' })
  })

  it('a commit that is on no remote is a job in progress, until it is pushed', () => {
    addRemoteAndPush()
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    git(repo, 'commit', '-q', '-am', 'second')
    expect(jobInProgress(repo)).toEqual({ inProgress: true, why: '1 unpushed commit' })
    git(repo, 'checkout', '-q', '-b', 'feature')   // a branch with no upstream counts too
    writeFileSync(join(repo, 'a.txt'), 'three\n')
    git(repo, 'commit', '-q', '-am', 'third')
    expect(jobInProgress(repo)).toEqual({ inProgress: true, why: '2 unpushed commits' })
    git(repo, 'push', '-q', 'origin', 'feature')
    expect(jobInProgress(repo)).toEqual({ inProgress: false, why: null })
  })

  it('a repo with no remote only counts uncommitted work', () => {
    expect(jobInProgress(repo)).toEqual({ inProgress: false, why: null })
    writeFileSync(join(repo, 'a.txt'), 'two\n')
    expect(jobInProgress(repo).inProgress).toBe(true)
  })

  it('works from a subdirectory and never leaves an index lock', () => {
    addRemoteAndPush()
    execFileSync('mkdir', ['-p', join(repo, 'sub')])
    writeFileSync(join(repo, 'sub', 'b.txt'), 'x\n')
    expect(jobInProgress(join(repo, 'sub')).inProgress).toBe(true)
    expect(existsSync(join(repo, '.git', 'index.lock'))).toBe(false)
  })

  it('a folder that is not a repo, a missing folder and no folder all read as no job', () => {
    expect(jobInProgress(dir)).toEqual({ inProgress: false, why: null })
    expect(jobInProgress(join(dir, 'does-not-exist'))).toEqual({ inProgress: false, why: null })
    expect(jobInProgress(null)).toEqual({ inProgress: false, why: null })
    expect(jobInProgress(undefined)).toEqual({ inProgress: false, why: null })
  })
})
