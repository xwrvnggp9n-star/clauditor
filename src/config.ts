import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'

const CONFIG_DIR = resolve(homedir(), '.clauditor')
const CONFIG_FILE = resolve(CONFIG_DIR, 'config.json')

export interface ProjectHubConfig {
  apiKey: string
  url: string
  developerHash: string
  teamName?: string
  projectId?: string     // Hub project UUID — set during login project picker
  projectName?: string   // Friendly project name
  projectHash?: string   // Hub project hash — used in API calls
}

export interface ClauditorUserConfig {
  rotation: {
    enabled: boolean
    threshold: number
    minTurns: number
    /** Also rotate once context reaches this % of the model's window (0 = off) */
    contextBlockPct: number
    /**
     * Grace band above contextBlockPct, as a % of it (0 = off). While the repo
     * has uncommitted or unpushed work, prompts go through until context
     * passes contextBlockPct * (1 + graceOverPct / 100).
     */
    graceOverPct: number
    /**
     * Rotate early, at this % of contextBlockPct, when a prompt starts one of
     * heavyCommands and no job is in progress (0 = off).
     */
    heavyAtPct: number
    /** Slash commands that start a token-heavy job, e.g. ["app-audit", "refactor"] */
    heavyCommands: string[]
    /** Command shown for resuming when the session isn't under `clauditor run` */
    resumeCommand: string
  }
  notifications: {
    desktop: boolean
  }
  /** Claude desktop app sessions: hooks are no-ops there unless enabled */
  desktopApp: {
    enabled: boolean
  }
  /** Per-project hub config, keyed by normalized git remote URL */
  projects?: Record<string, ProjectHubConfig>
}

const DEFAULTS: ClauditorUserConfig = {
  rotation: {
    enabled: true,
    threshold: 100_000,
    minTurns: 30,
    contextBlockPct: 0,
    graceOverPct: 0,
    heavyAtPct: 0,
    heavyCommands: [],
    resumeCommand: 'clauditor run -- "/clauditor continue"',
  },
  notifications: {
    desktop: true,
  },
  desktopApp: {
    enabled: false,
  },
}

/**
 * Read config synchronously — safe for hooks (separate processes).
 * Falls back to defaults if file doesn't exist.
 */
export function readConfig(): ClauditorUserConfig {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf-8'))
    return {
      rotation: { ...DEFAULTS.rotation, ...raw.rotation },
      notifications: { ...DEFAULTS.notifications, ...raw.notifications },
      desktopApp: { ...DEFAULTS.desktopApp, ...raw.desktopApp },
      projects: raw.projects ? { ...raw.projects } : undefined,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

/**
 * Get hub config for a specific project (by normalized git remote URL).
 */
export function getProjectHubConfig(gitRemoteUrl: string): ProjectHubConfig | null {
  const config = readConfig()
  return config.projects?.[gitRemoteUrl] ?? null
}

/**
 * Save hub config for a specific project.
 */
export function setProjectHubConfig(gitRemoteUrl: string, hubConfig: ProjectHubConfig): void {
  const config = readConfig()
  if (!config.projects) config.projects = {}
  config.projects[gitRemoteUrl] = hubConfig
  writeConfig(config)
}

/**
 * Write the full config to disk.
 */
export function writeConfig(config: ClauditorUserConfig): void {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n')
}

/**
 * Write config. Only writes if file doesn't exist (preserves user edits).
 */
export function writeConfigIfMissing(): void {
  try {
    readFileSync(CONFIG_FILE)
    // File exists — don't overwrite
  } catch {
    mkdirSync(CONFIG_DIR, { recursive: true })
    writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2) + '\n')
  }
}
