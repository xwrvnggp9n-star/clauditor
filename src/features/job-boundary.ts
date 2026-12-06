import { execFileSync } from 'node:child_process'

/**
 * Rotation at a job boundary.
 *
 * The context limit (`rotation.contextBlockPct`) used to be a hard line: the
 * first prompt sent past it was refused and the session rotated, even when
 * that prompt was a follow-up to work still in flight. With a grace band
 * (`rotation.graceOverPct`), a prompt sent past the limit goes through while
 * a job is in progress, up to a hard limit of `contextBlockPct * (1 + grace/100)`.
 * The first prompt sent with no job in progress rotates, and so does any
 * prompt past the hard limit.
 *
 * "In progress" means the session's repo has uncommitted changes or commits
 * that are on no remote: once the work is committed and pushed, the job is done.
 *
 * A prompt that starts a heavy command (`rotation.heavyCommands`) rotates
 * early, at `heavyAtPct`% of the limit, so the heavy job starts in a fresh
 * session. It never does so while a job is in progress.
 */

export interface JobState {
  inProgress: boolean
  /** Why, for the activity log: "uncommitted changes", "2 unpushed commits" */
  why: string | null
}

export type RotationReason =
  | 'off'              // context rotation disabled
  | 'below-limit'
  | 'job-in-progress'  // past the limit, inside the grace band, work in flight
  | 'limit'            // past the limit with no job in progress (or no grace band)
  | 'hard-limit'       // past the grace band: rotate whatever is in flight
  | 'heavy-job'        // under the limit, but this prompt starts a heavy command

export interface RotationDecision {
  rotate: boolean
  reason: RotationReason
  /** Context as a percentage of the model's window, not rounded */
  pct: number
  /** The hard limit as a percentage of the window (equals the limit when there is no grace band) */
  hardPct: number
  job: JobState | null
}

/** The hard limit, as a percentage of the window. 0 when context rotation is off. */
export function hardLimitPct(blockPct: number, graceOverPct: number): number {
  if (!(blockPct > 0)) return 0
  const grace = graceOverPct > 0 ? graceOverPct : 0
  return Math.round(blockPct * (1 + grace / 100) * 100) / 100
}

/**
 * Has context reached `pct`% of the window, compared exactly? The limit itself
 * is compared on the rounded percentage (19.5% counts as 20%); a hard limit
 * past a grace band is not, or a 23% hard limit would trip at 22.5%.
 */
export function reachedExactPct(contextSize: number, limit: number, pct: number): boolean {
  return limit > 0 && (contextSize / limit) * 100 >= pct
}

/** The slash command a prompt starts with: "/app-audit foo" → "app-audit", "/x:cgr" → "cgr". */
export function commandOf(prompt: string | null | undefined): string | null {
  const m = /^\s*\/([\w:.-]+)/.exec(prompt || '')
  if (!m) return null
  return m[1].split(':').pop()!.toLowerCase() || null
}

export function isHeavyPrompt(prompt: string | null | undefined, heavyCommands: string[] | undefined): boolean {
  const cmd = commandOf(prompt)
  if (!cmd || !Array.isArray(heavyCommands)) return false
  return heavyCommands.some((c) => typeof c === 'string' && c.replace(/^\//, '').toLowerCase() === cmd)
}

/**
 * Is there work in flight in this directory's git repo? Any failure (not a
 * repo, git missing, a slow repo hitting the timeout) reads as "no", which
 * falls back to rotating at the limit as before.
 */
/** Total time the git calls in jobInProgress may take. */
export const JOB_CHECK_BUDGET_MS = 3000

export function jobInProgress(cwd: string | null | undefined): JobState {
  const none: JobState = { inProgress: false, why: null }
  if (!cwd) return none
  // One budget for all the git calls, so a slow repo can't hold a prompt up
  // for more than JOB_CHECK_BUDGET_MS in total.
  const deadline = Date.now() + JOB_CHECK_BUDGET_MS
  const git = (...args: string[]): string => {
    const left = deadline - Date.now()
    if (left <= 0) throw new Error('job check out of time')
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8',
      timeout: left,
      stdio: ['ignore', 'pipe', 'ignore'],
      // Read-only: never take the index lock, so a hook can't leave one behind.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    })
  }
  try {
    if (git('status', '--porcelain').trim()) return { inProgress: true, why: 'uncommitted changes' }
    // A repo with no remote has nothing to push to, so every commit in it is
    // "on no remote" forever. Counting those would keep such a repo in
    // progress for good; there, only uncommitted work counts.
    if (!git('remote').trim()) return none
    const n = parseInt(git('rev-list', '--count', 'HEAD', '--not', '--remotes').trim(), 10)
    if (n > 0) return { inProgress: true, why: `${n} unpushed commit${n === 1 ? '' : 's'}` }
  } catch {}
  return none
}

export function decideContextRotation(input: {
  contextSize: number
  /** The model's context window, in tokens */
  limit: number
  blockPct: number
  graceOverPct: number
  heavyAtPct: number
  /** Does the prompt start a heavy command? */
  heavy: boolean
  /** Looked up only when the answer can change the decision */
  job: () => JobState
}): RotationDecision {
  const { contextSize, limit, blockPct, graceOverPct, heavyAtPct, heavy } = input
  const pct = limit > 0 ? (contextSize / limit) * 100 : 0
  const hardPct = hardLimitPct(blockPct, graceOverPct)
  if (!(blockPct > 0)) return { rotate: false, reason: 'off', pct, hardPct, job: null }

  // Same rounding as exceedsContextPct, so with no grace band nothing changes.
  const pastLimit = Math.round(pct) >= blockPct
  const hasGrace = hardPct > blockPct

  if (pastLimit) {
    if (!hasGrace) return { rotate: true, reason: 'limit', pct, hardPct, job: null }
    if (pct >= hardPct) return { rotate: true, reason: 'hard-limit', pct, hardPct, job: null }
    const job = input.job()
    return job.inProgress
      ? { rotate: false, reason: 'job-in-progress', pct, hardPct, job }
      : { rotate: true, reason: 'limit', pct, hardPct, job }
  }

  if (heavy && heavyAtPct > 0 && pct >= blockPct * (heavyAtPct / 100)) {
    const job = input.job()
    if (!job.inProgress) return { rotate: true, reason: 'heavy-job', pct, hardPct, job }
    return { rotate: false, reason: 'below-limit', pct, hardPct, job }
  }

  return { rotate: false, reason: 'below-limit', pct, hardPct, job: null }
}
