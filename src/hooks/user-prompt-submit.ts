import { readFileSync } from 'node:fs'
import { saveSessionState as saveSState, extractSessionStateFromTranscript, readRecentHandoffs, extractHandoffDescription, recordOriginFromNewestHandoff } from '../features/session-state.js'
import { readConfig } from '../config.js'
import { loadCalibration } from '../features/calibration.js'
import { contextSizeOf, contextLimitForModel } from '../features/context-limit.js'
import { decideContextRotation, isHeavyPrompt, jobInProgress } from '../features/job-boundary.js'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { logActivity } from '../features/activity-log.js'
import { requestRotation, manualRestartSteps } from '../features/auto-rotate.js'
import { readStdin, readJsonFile, writeJsonFileAtomic, findTranscriptPathSync } from './shared.js'
import { isResumePrompt } from '../features/session-origin.js'
import { appendRequest, chainRootFor } from '../features/request-log.js'

/**
 * UserPromptSubmit hook — fires BEFORE Claude processes the user's prompt.
 *
 * This is the breakthrough: we can BLOCK before any tokens are wasted.
 * If the session's waste factor is too high, we block the prompt and
 * show the user exactly why and what to do.
 *
 * The user sees this BEFORE burning another 300k tokens on a turn.
 */

interface UserPromptSubmitInput {
  session_id: string
  transcript_path?: string
  cwd?: string
  hook_event_name: 'UserPromptSubmit'
  prompt?: string
}

// Thresholds are auto-calibrated from user's session history.
// See src/features/calibration.ts for the algorithm.
const BLOCK_NUDGE_FILE = resolve(homedir(), '.clauditor', 'prompt-block-nudge.json')

export async function handleUserPromptSubmitHook(): Promise<void> {
  const input = await readStdin()
  let hookInput: UserPromptSubmitInput

  try {
    hookInput = JSON.parse(input)
  } catch {
    process.stdout.write('{}')
    return
  }

  // `/clauditor continue`: carry the chain's original prompt into this session
  if (hookInput.prompt && isResumePrompt(hookInput.prompt)) {
    try { recordOriginFromNewestHandoff(hookInput.session_id, hookInput.cwd ?? null) } catch {}
  }

  // Log the prompt verbatim to the chain's request log, before anything can
  // refuse it: a handoff summary may drop an ask, this file never does.
  appendRequest({ cwd: hookInput.cwd, sessionId: hookInput.session_id, prompt: hookInput.prompt })

  // Check if this is a "continue" prompt — if so, block with handoff context
  // Uses exit code 2 + stderr (same as PostToolUse rotation) which works in both CLI and VS Code
  const continueBlock = checkContinuePrompt(hookInput)
  if (continueBlock) {
    process.stderr.write(continueBlock.reason)
    process.stdout.write('{}')
    process.exit(2)
    return
  }

  // Check config
  const config = readConfig()
  if (!config.rotation.enabled) {
    process.stdout.write('{}')
    return
  }

  // Check if already blocked this session (only block once)
  const blocked = readJsonFile<Record<string, boolean>>(BLOCK_NUDGE_FILE, {})

  // Skip if already blocked by either UserPromptSubmit or PostToolUse
  if (blocked[hookInput.session_id] || blocked[`post-${hookInput.session_id}`]) {
    process.stdout.write('{}')
    return
  }

  try {
    const sessionId = hookInput.session_id
    const transcriptPath = hookInput.transcript_path || findTranscriptPathSync(sessionId)
    if (!transcriptPath) {
      process.stdout.write('{}')
      return
    }

    const analysis = analyzeSession(transcriptPath)
    if (!analysis) {
      process.stdout.write('{}')
      return
    }

    const cal = loadCalibration()
    const wasteFactor = analysis.baseline > 0
      ? Math.round(analysis.current / analysis.baseline)
      : 0
    // Past the context limit a prompt still goes through while a job is in
    // progress (uncommitted or unpushed work), up to the hard limit. See
    // features/job-boundary.ts.
    const jobCwd = hookInput.cwd || analysis.cwd || null
    const rotation = decideContextRotation({
      contextSize: analysis.contextSize,
      limit: contextLimitForModel(analysis.model),
      blockPct: config.rotation.contextBlockPct,
      graceOverPct: config.rotation.graceOverPct,
      heavyAtPct: config.rotation.heavyAtPct,
      heavy: isHeavyPrompt(hookInput.prompt, config.rotation.heavyCommands),
      job: () => jobInProgress(jobCwd),
    })
    const context = { exceeded: rotation.rotate, pct: Math.round(rotation.pct) }
    const wasteBlock = analysis.turns >= cal.minTurns && wasteFactor >= cal.wasteThreshold

    if (!context.exceeded && !wasteBlock) {
      if (rotation.reason === 'job-in-progress') {
        logActivity({
          type: 'context_warning',
          session: sessionId.slice(0, 8),
          message: `ALLOWED prompt — context ${context.pct}% full, past the ${config.rotation.contextBlockPct}% limit: ` +
            `job in progress (${rotation.job?.why}); rotates at the next boundary or at ${rotation.hardPct}%`,
        }).catch(() => {})
      }
      process.stdout.write('{}')
      return
    }
    const heavyEarly = rotation.rotate && rotation.reason === 'heavy-job'

    // BLOCK — save context and tell the user
    blocked[sessionId] = true
    try { writeJsonFileAtomic(BLOCK_NUDGE_FILE, blocked) } catch {}

    // Save rich session state to ~/.clauditor/last-session.md
    // Use transcript extraction for full context (commits, commands, user messages)
    const richState = extractSessionStateFromTranscript(sessionId, transcriptPath)
    if (richState) {
      saveSState(richState)
    } else {
      // Fallback to basic metadata
      saveSState({
        savedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
        branch: analysis.branch,
        turns: analysis.turns,
        tokensPerTurn: Math.round(analysis.current / 1000),
        wasteFactor,
        filesModified: analysis.filesModified,
        cwd: analysis.cwd,
        originalTask: null,
        recentUserMessages: [],
        userRequests: [],
        sessionId,
        chainRoot: chainRootFor(sessionId),
        gitCommits: [],
        keyCommands: [],
        filesRead: [],
        lastAssistantMessage: null,
      })
    }

    logActivity({
      type: 'context_warning',
      session: sessionId.slice(0, 8),
      message: context.exceeded
        ? `BLOCKED prompt — context ${context.pct}% full (${Math.round(analysis.contextSize / 1000)}k tokens, limit ${config.rotation.contextBlockPct}%` +
          (heavyEarly ? `; heavy command, rotating first` : rotation.reason === 'hard-limit' ? `; hard limit ${rotation.hardPct}%` : ``) + `)`
        : `BLOCKED prompt — ${wasteFactor}x waste factor (${Math.round(analysis.current / 1000)}k/turn vs ${Math.round(analysis.baseline / 1000)}k baseline)`,
    }).catch(() => {})

    // Under `clauditor run`: the wrapper ends this claude and resumes in a fresh one
    const autoRestart = requestRotation({
      state: 'ready',
      sessionId,
      cwd: hookInput.cwd || analysis.cwd,
      prompt: hookInput.prompt || null,
    })

    // Output block decision
    const filesList = analysis.filesModified.length > 0
      ? analysis.filesModified.slice(0, 10).join(', ')
      : 'none tracked'

    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason:
        `\n╔══════════════════════════════════════════════════════════════╗\n` +
        (context.exceeded
          ? `║  clauditor: Context window is ${context.pct}% full                        ║\n` +
            `╚══════════════════════════════════════════════════════════════╝\n\n` +
            (heavyEarly
              ? `This session is at ${Math.round(analysis.contextSize / 1000)}k tokens, close to your ${config.rotation.contextBlockPct}% rotation limit, ` +
                `and this prompt starts a heavy command.\nRotating first so it runs in a fresh session.\n\n`
              : `This session is at ${Math.round(analysis.contextSize / 1000)}k tokens, past your ${config.rotation.contextBlockPct}% rotation limit.\n` +
                `Every turn re-sends all of it.\n\n`)
          : `║  clauditor: Session using ${wasteFactor}x more quota than necessary  ║\n` +
            `╚══════════════════════════════════════════════════════════════╝\n\n` +
            `Your turns started at ${Math.round(analysis.baseline / 1000)}k tokens.\n` +
            `They're now at ${Math.round(analysis.current / 1000)}k tokens.\n` +
            `Each turn uses ${wasteFactor}x more quota than when this session started.\n\n`) +
        `Session state saved.\n` +
        `  Branch: ${analysis.branch || 'unknown'}\n` +
        `  Files: ${filesList}\n` +
        `  Turns: ${analysis.turns}\n\n` +
        (autoRestart
          ? `Restarting in a fresh session — your message will be sent there.`
          : manualRestartSteps(hookInput.cwd || analysis.cwd || null, config.rotation.resumeCommand) +
            `\n\nYour message was not sent — send it again in the new session.`),
    }))
  } catch {
    process.stdout.write('{}')
  }
}

interface SessionAnalysis {
  turns: number
  baseline: number      // avg tokens/turn for first 5 turns
  current: number       // avg tokens/turn for last 5 turns
  contextSize: number   // context tokens on the last turn
  model: string | null
  cwd: string | null
  branch: string | null
  filesModified: string[]
}

function analyzeSession(transcriptPath: string): SessionAnalysis | null {
  try {
    const content = readFileSync(transcriptPath, 'utf-8')
    const lines = content.split('\n')

    const turnTokens: number[] = []
    let contextSize = 0
    let model: string | null = null
    const filesModified = new Set<string>()
    let cwd: string | null = null
    let branch: string | null = null

    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const r = JSON.parse(lines[i])
        if (r.type === 'user' && r.cwd && !cwd) {
          cwd = r.cwd
          branch = r.gitBranch || null
        }
      } catch {}
    }

    for (const line of lines) {
      try {
        const r = JSON.parse(line)
        if (r.type === 'assistant' && r.message?.usage) {
          const u = r.message.usage
          const total = (u.input_tokens || 0) + (u.output_tokens || 0) +
            (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
          turnTokens.push(total)
          contextSize = contextSizeOf(u)
          model = r.message.model || model
        }
        if (r.type === 'assistant' && r.message?.content) {
          for (const block of r.message.content) {
            if (block.type === 'tool_use' && (block.name === 'Edit' || block.name === 'Write')) {
              const fp = block.input?.file_path
              if (fp) filesModified.add(fp.split('/').pop() || fp)
            }
          }
        }
      } catch {}
    }

    if (turnTokens.length < 20) return null // minimum for analysis, not blocking

    const baseline = turnTokens.slice(0, 5).reduce((a, b) => a + b, 0) / Math.min(5, turnTokens.length)
    const current = turnTokens.slice(-5).reduce((a, b) => a + b, 0) / Math.min(5, turnTokens.length)

    return {
      turns: turnTokens.length,
      baseline,
      current,
      contextSize,
      model,
      cwd,
      branch,
      filesModified: Array.from(filesModified),
    }
  } catch {
    return null
  }
}



// findTranscriptPathSync and readStdin imported from ./shared.js

/**
 * Regex to detect "continue where I left off" style prompts.
 * Matches variations like:
 *   "continue", "continue where I left off", "pick up where we left off",
 *   "resume", "resume previous session", "keep going", "carry on",
 *   "what were we working on", "where did we leave off"
 */
const CONTINUE_PATTERNS = [
  /^\s*continue\s*$/i,
  /^\s*continue\s+(where|from|with)/i,
  /^\s*pick\s+up/i,
  /^\s*resume\s*$/i,
  /^\s*resume\s+(work|session|previous|where|from)/i,
  /^\s*keep\s+going/i,
  /^\s*carry\s+on/i,
  /^\s*where\s+(did|were)\s+(we|i|you)\s+(leave|left)/i,
  /^\s*what\s+(were|was)\s+(we|i|you)\s+(working|doing)/i,
  /^\s*let'?s?\s+continue/i,
  /^\s*continue\s+here/i,
  /^\s*start\s+from\s+where/i,
  /^\s*pick\s+it\s+up/i,
  /^\s*back\s+to\s+(work|where)/i,
]

function isContinuePrompt(prompt: string): boolean {
  return CONTINUE_PATTERNS.some(p => p.test(prompt.trim()))
}

/**
 * If the user says "continue" and there are recent handoffs, block with the handoff context.
 * This is a hard stop — the user sees the context and must press Enter to proceed.
 */
function shortenPath(filePath: string): string {
  const home = homedir()
  if (filePath.startsWith(home)) {
    return '~' + filePath.slice(home.length)
  }
  return filePath
}

function checkContinuePrompt(hookInput: UserPromptSubmitInput): { decision: string; reason: string } | null {
  const prompt = hookInput.prompt || ''
  if (!isContinuePrompt(prompt)) return null

  // Don't block if this is an existing session (has assistant turns).
  // The user might be saying "continue here" after dismissing a rotation block,
  // meaning "keep working in this session" — not "load a handoff."
  if (hookInput.transcript_path) {
    try {
      const transcript = readFileSync(hookInput.transcript_path, 'utf-8')
      const hasAssistantTurns = transcript.includes('"type":"assistant"')
      if (hasAssistantTurns) return null
    } catch {
      // Can't read transcript — proceed with block (safe default for new sessions)
    }
  }

  const handoffs = readRecentHandoffs()
  if (handoffs.length === 0) return null

  // Helper: short project label for cross-project sessions
  const currentCwd = hookInput.cwd || null
  const projectLabel = (h: typeof handoffs[0]): string => {
    if (!h.project || h.project === currentCwd) return ''
    const name = h.project.split('/').pop() || h.project
    return ` [${name}]`
  }

  if (handoffs.length === 1) {
    const h = handoffs[0]
    const timeAgo = Math.round((Date.now() - h.timestamp) / 60000)
    const timeStr = timeAgo < 60 ? `${timeAgo}m ago` : `${Math.round(timeAgo / 60)}h ago`
    const desc = extractHandoffDescription(h)
    const shortPath = shortenPath(h.path)
    const label = projectLabel(h)

    return {
      decision: 'block',
      reason:
        `\n╔══════════════════════════════════════════════════════════════╗\n` +
        `║  clauditor: Previous session found (saved ${timeStr})        ║\n` +
        `╚══════════════════════════════════════════════════════════════╝\n\n` +
        `  ${desc}${label}\n\n` +
        `To continue, copy and paste this:\n\n` +
        `  read ${shortPath} and continue where I left off\n\n` +
        `Or type something else to start fresh.`,
    }
  }

  // Multiple handoffs — present choice with copyable prompts
  const choices = handoffs.slice(0, 5).map((h, i) => {
    const timeAgo = Math.round((Date.now() - h.timestamp) / 60000)
    const timeStr = timeAgo < 60 ? `${timeAgo}m ago` : `${Math.round(timeAgo / 60)}h ago`
    const desc = extractHandoffDescription(h)
    const shortPath = shortenPath(h.path)
    const label = projectLabel(h)

    return `  ${i + 1}. (${timeStr}) ${desc}${label}\n     → read ${shortPath} and continue where I left off`
  })

  const lines = choices.join('\n\n')

  return {
    decision: 'block',
    reason:
      `\n╔══════════════════════════════════════════════════════════════╗\n` +
      `║  clauditor: ${handoffs.length} recent sessions found                       ║\n` +
      `╚══════════════════════════════════════════════════════════════╝\n\n` +
      lines + `\n\n` +
      `Copy one of the → lines above, or type something else to start fresh.`,
  }
}

handleUserPromptSubmitHook().catch((err) => {
  process.stderr.write(`clauditor user-prompt-submit hook error: ${err}\n`)
  process.stdout.write('{}')
  process.exit(0)
})
