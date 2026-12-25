// Domain layer: where sessions live on disk and what we do to them.
// UI lives in index.tsx, the deletion engine in complete-delete.ts.
import { readdir, readFile, stat } from "fs/promises"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "fs"
import { basename, join, sep } from "path"
import { homedir } from "os"
import { setImmediate as nextTurn } from "timers/promises"
import type { CleanItem } from "./clean"
import { knownMeta } from "./transcripts"
import type { TranscriptFile, TranscriptMeta } from "./transcripts"
import {
  deleteSessionData,
  findOrphanArtifacts,
  formatBytes,
  trashPath,
  trashPaths,
} from "./complete-delete"

export const HOME = homedir()
const DEFAULT_CONFIG_DIR = join(HOME, ".claude")

// Follows Claude Code's own CLAUDE_CONFIG_DIR, so whichever profile the caller
// is in, we browse that profile's sessions. spawnSync inherits our env, so the
// resumed session lands in the same profile too.
export const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || DEFAULT_CONFIG_DIR
const IS_DEFAULT_PROFILE = CONFIG_DIR === DEFAULT_CONFIG_DIR

export const CLAUDE_PROJECTS = join(CONFIG_DIR, "projects")
// The default profile keeps its config at ~/.claude.json, NOT inside the config
// dir — ~/.claude/.claude.json also exists but is an empty decoy. Every other
// profile does keep it inside. Hence the split rather than one join().
export const CLAUDE_JSON = IS_DEFAULT_PROFILE
  ? join(HOME, ".claude.json")
  : join(CONFIG_DIR, ".claude.json")

export const CLAUDE_ENV = { configDir: CONFIG_DIR, claudeJsonPath: CLAUDE_JSON }

// Our own state (chats, labels, pins, tags) is scoped per profile too, so one
// profile's chats never surface in another's list.
const PROFILE_SUFFIX = basename(CONFIG_DIR).replace(/^\.claude-?/, "")
const CLAUDE_SESSIONS_DIR = join(
  HOME,
  PROFILE_SUFFIX ? `.claude-sessions-${PROFILE_SUFFIX}` : ".claude-sessions",
)
export const CHATS_DIR = join(CLAUDE_SESSIONS_DIR, "chats")
const SESSION_LABELS_FILE = join(CLAUDE_SESSIONS_DIR, "session-labels.json")
const SESSION_PINS_FILE = join(CLAUDE_SESSIONS_DIR, "session-pins.json")
const SESSION_TAGS_FILE = join(CLAUDE_SESSIONS_DIR, "session-tags.json")

export type Session = {
  dir: string
  label: string
  title?: string
  prompt?: string
  path: string
  type: "chat" | "code"
  mtime: number
  ago: string
  claudeProjectDir: string
  sessionId?: string
  projectLabel?: string
  hasClaudeMd?: boolean
  pinned?: boolean
  tag?: string
  // Set until the transcript has been read: title and prompt are still unknown.
  unread?: TranscriptFile
}

export type DeleteOutcome = "done" | "live-marker" | "live-recent" | "failed"

// value-based identity — survives list reloads that recreate Session objects
export const sessionKey = (s: Session) => `${s.dir}\u0000${s.sessionId ?? ""}`

// chat prompt folders we own live under CHATS_DIR; anything else typed as
// "chat" (notably a session whose cwd was the home directory itself) must
// never be trashed as one
export const isManagedChatDir = (dir: string) =>
  dir.startsWith(CHATS_DIR + sep)

export const slugify = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")

export const humanLabel = (dir: string) => {
  const base = dir.split(/[\\/]/).pop() || dir
  const words = base
    .replace(/^[._-]+/, "")
    .replace(/[-_]+/g, " ")
    .trim()
  return (words || base).replace(/\b\w/g, (c) => c.toUpperCase())
}

export const kebabLabel = (dir: string) => dir.split(/[\\/]/).pop() || dir

export const timeAgo = (mtime: number) => {
  const diff = Date.now() / 1000 - mtime
  const m = Math.floor(diff / 60)
  const h = Math.floor(diff / 3600)
  const d = Math.floor(diff / 86400)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m`
  if (h < 24) return `${h}h`
  if (d === 1) return "yesterday"
  if (d < 7) return `${d}d`
  return new Date(mtime * 1000).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
  })
}

export const removeFromClaudeJson = (dir: string) => {
  try {
    const json = JSON.parse(readFileSync(CLAUDE_JSON, "utf8"))
    if (json.projects?.[dir]) {
      delete json.projects[dir]
      writeFileSync(CLAUDE_JSON, JSON.stringify(json, null, 2))
    }
  } catch {}
}

export const toProjectDirName = (absPath: string) =>
  absPath.replace(/[^a-zA-Z0-9]/g, "-")

const buildSessionLabel = (
  sessionTitle: string,
  firstPrompt: string,
  fallback: string,
) => {
  if (sessionTitle && firstPrompt && sessionTitle !== firstPrompt) {
    return `${sessionTitle} — ${firstPrompt}`
  }
  return sessionTitle || firstPrompt || fallback
}

export const withMeta = (session: Session, meta: TranscriptMeta): Session => ({
  ...session,
  unread: undefined,
  label: buildSessionLabel(
    meta.title,
    meta.prompt,
    session.projectLabel ?? session.label,
  ),
  title: meta.title || undefined,
  prompt: meta.prompt || undefined,
})

const loadSessionLabels = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(SESSION_LABELS_FILE, "utf8"))
  } catch {
    return {}
  }
}

export const saveSessionLabel = (key: string, label: string) => {
  const labels = loadSessionLabels()
  labels[key] = label
  writeFileSync(SESSION_LABELS_FILE, JSON.stringify(labels, null, 2))
}

export const removeSessionLabel = (key: string) => {
  const labels = loadSessionLabels()
  if (!(key in labels)) return
  delete labels[key]
  writeFileSync(SESSION_LABELS_FILE, JSON.stringify(labels, null, 2))
}

const loadSessionPins = (): Set<string> => {
  try {
    return new Set(JSON.parse(readFileSync(SESSION_PINS_FILE, "utf8")))
  } catch {
    return new Set()
  }
}

export const toggleSessionPin = (dir: string) => {
  const pins = loadSessionPins()
  if (pins.has(dir)) pins.delete(dir)
  else pins.add(dir)
  writeFileSync(SESSION_PINS_FILE, JSON.stringify([...pins], null, 2))
}

const loadSessionTags = (): Record<string, string> => {
  try {
    return JSON.parse(readFileSync(SESSION_TAGS_FILE, "utf8"))
  } catch {
    return {}
  }
}

export const saveSessionTag = (dir: string, tag: string) => {
  const tags = loadSessionTags()
  if (tag.trim()) tags[dir] = tag.trim()
  else delete tags[dir]
  writeFileSync(SESSION_TAGS_FILE, JSON.stringify(tags, null, 2))
}

// Lists every session from file names and dates alone, so the rows and their order
// are complete and final at once. Titles and prompts come later, from `unread`.
export const loadSessions = async (): Promise<Session[]> => {
  const sessions: Session[] = []

  if (existsSync(CLAUDE_JSON)) {
    try {
      const projectPaths = Object.keys(
        JSON.parse(readFileSync(CLAUDE_JSON, "utf8")).projects ?? {},
      )
      await Promise.all(
        projectPaths.map(async (cwd) => {
          try {
            const claudeProjectDir = join(
              CLAUDE_PROJECTS,
              toProjectDirName(cwd),
            )
            if (!existsSync(claudeProjectDir)) return
            const jsonlFiles = (await readdir(claudeProjectDir)).filter(
              (f: string) => f.endsWith(".jsonl"),
            )
            if (!jsonlFiles.length) return
            const shortPath = cwd.replace(HOME, "~")
            const type =
              cwd === HOME || cwd.startsWith(CHATS_DIR) ? "chat" : "code"
            const projectLabel =
              type === "chat" ? humanLabel(cwd) : kebabLabel(cwd)
            await Promise.all(
              jsonlFiles.map(async (f: string) => {
                try {
                  const jsonlPath = join(claudeProjectDir, f)
                  const { mtimeMs, size } = await stat(jsonlPath)
                  const mtime = mtimeMs / 1000
                  const sessionId = f.replace(".jsonl", "")
                  const transcript = { path: jsonlPath, mtime, size }
                  sessions.push({
                    dir: cwd,
                    label: projectLabel,
                    unread: type === "code" ? transcript : undefined,
                    path: shortPath,
                    type,
                    mtime,
                    ago: timeAgo(mtime),
                    claudeProjectDir,
                    sessionId,
                    projectLabel,
                    hasClaudeMd:
                      type === "chat" && existsSync(join(cwd, "CLAUDE.md")),
                  })
                } catch {}
              }),
            )
          } catch {}
        }),
      )
    } catch {}
  }

  if (existsSync(CHATS_DIR)) {
    try {
      const existingDirs = new Set(sessions.map((s) => s.dir))
      for (const dir of await readdir(CHATS_DIR)) {
        try {
          const fullPath = join(CHATS_DIR, dir)
          const dirStat = await stat(fullPath)
          if (!dirStat.isDirectory() || existingDirs.has(fullPath)) continue
          const mtime = dirStat.mtimeMs / 1000
          sessions.push({
            dir: fullPath,
            label: humanLabel(fullPath),
            path: fullPath.replace(HOME, "~"),
            type: "chat",
            mtime,
            ago: timeAgo(mtime),
            claudeProjectDir: "",
            projectLabel: humanLabel(fullPath),
            hasClaudeMd: existsSync(join(fullPath, "CLAUDE.md")),
          })
        } catch {}
      }
    } catch {}
  }

  const labelOverrides = loadSessionLabels()
  for (const s of sessions) {
    const override =
      (s.sessionId && labelOverrides[s.sessionId]) || labelOverrides[s.dir]
    if (override) {
      s.label = override
      s.unread = undefined
    }
  }

  const pins = loadSessionPins()
  const tagOverrides = loadSessionTags()
  for (const s of sessions) {
    if (s.type === "chat") {
      s.pinned = pins.has(s.dir)
      s.tag = tagOverrides[s.dir]
    }
  }

  return sessions
    .map((s) => {
      const meta = s.unread && knownMeta(s.unread)
      return meta ? withMeta(s, meta) : s
    })
    .sort(
      (a, b) => b.mtime - a.mtime || sessionKey(a).localeCompare(sessionKey(b)),
    )
}

export const findCleanItems = async (): Promise<CleanItem[]> => {
  const items: CleanItem[] = []

  if (!existsSync(CLAUDE_JSON)) return items

  // Without the list of projects every history would look orphaned.
  let projects: Record<string, unknown> | undefined
  try {
    projects = JSON.parse(readFileSync(CLAUDE_JSON, "utf8")).projects
  } catch {}
  if (!projects) return items

  const projectPaths = Object.keys(projects)
  // Different paths can share one history folder (`a-b` and `a/b`). Such a folder
  // is never removed on behalf of one of them.
  const owners = new Map<string, number>()
  for (const cwd of projectPaths) {
    const name = toProjectDirName(cwd)
    owners.set(name, (owners.get(name) ?? 0) + 1)
  }

  for (const cwd of projectPaths) {
    const projectDir = join(CLAUDE_PROJECTS, toProjectDirName(cwd))
    const shortCwd = cwd.replace(HOME, "~")
    const isShared = owners.get(toProjectDirName(cwd))! > 1

    if (!existsSync(cwd)) {
      items.push({
        id: `ghost:${cwd}`,
        label: shortCwd,
        reason: "ghost (directory deleted)",
        execute: () => {
          removeFromClaudeJson(cwd)
          if (!isShared && existsSync(projectDir))
            trashPath(projectDir)
        },
      })
      continue
    }

    if (!existsSync(projectDir)) {
      items.push({
        id: `no-history:${cwd}`,
        label: shortCwd,
        reason: "no history",
        execute: () => removeFromClaudeJson(cwd),
      })
      continue
    }

    try {
      const jsonlFiles = (await readdir(projectDir)).filter((f: string) =>
        f.endsWith(".jsonl"),
      )
      if (!jsonlFiles.length)
        items.push({
          id: `no-history:${cwd}`,
          label: shortCwd,
          reason: "no history",
          execute: () => {
            removeFromClaudeJson(cwd)
            if (!isShared) trashPath(projectDir)
          },
        })
    } catch {}
  }

  if (existsSync(CLAUDE_PROJECTS)) {
    const knownDirNames = new Set(projectPaths.map(toProjectDirName))
    try {
      for (const dir of await readdir(CLAUDE_PROJECTS)) {
        if (!knownDirNames.has(dir)) {
          const fullPath = join(CLAUDE_PROJECTS, dir)
          items.push({
            id: `orphan:${dir}`,
            label: fullPath.replace(HOME, "~"),
            reason: "orphaned history",
            execute: () => trashPath(fullPath),
          })
        }
      }
    } catch {}
  }

  // Session-keyed artifacts (checkpoints, tasks, jobs, ...) whose
  // transcript no longer exists — leftovers from tools and cleanups that
  // only ever removed the .jsonl. Aggregated per kind: a real config dir
  // can hold hundreds of these, and one batched trash call per kind keeps
  // both the list and the deletion time sane.
  try {
    const byKind = new Map<string, { paths: string[]; bytes: number }>()
    for (const orphan of findOrphanArtifacts(CLAUDE_ENV)) {
      const group = byKind.get(orphan.kind) ?? { paths: [], bytes: 0 }
      group.paths.push(orphan.path)
      group.bytes += orphan.bytes
      byKind.set(orphan.kind, group)
    }
    for (const [kind, group] of byKind)
      items.push({
        id: `artifacts:${kind}`,
        label: `${group.paths.length} × ${kind} (${formatBytes(group.bytes)})`,
        reason: "orphaned session artifacts",
        execute: () => {
          trashPaths(group.paths)
        },
      })
  } catch {}

  return items
}


export const deleteSession = (
  session: Session,
  force = false,
): DeleteOutcome => {
  if (session.sessionId) {
    // Remove every artifact the session left under the config dir, not
    // just the transcript — see complete-delete.ts for the full anatomy.
    let outcome: DeleteOutcome
    try {
      const res = deleteSessionData(session.sessionId, CLAUDE_ENV, trashPaths, force)
      outcome =
        res.status === "live"
          ? res.liveKind === "marker"
            ? "live-marker"
            : "live-recent"
          : res.status
    } catch {
      outcome = existsSync(
        join(session.claudeProjectDir, `${session.sessionId}.jsonl`),
      )
        ? "failed"
        : "done"
    }
    // chat sessions keep their prompt folder and label outside the config
    // dir — without this they reappear (empty) on next launch
    if (outcome === "done" && session.type === "chat") {
      if (isManagedChatDir(session.dir)) {
        try {
          trashPath(session.dir)
        } catch {}
      }
      removeSessionLabel(session.dir)
    }
    return outcome
  }
  if (session.type === "chat" && isManagedChatDir(session.dir)) {
    try {
      trashPath(session.dir)
      removeSessionLabel(session.dir)
    } catch {
      return existsSync(session.dir) ? "failed" : "done"
    }
  }
  return "done"
}

// Project dirs this batch fully emptied — only then is it safe to sweep the
// shared project dir and its .claude.json entry; a session that was kept
// (live or failed) still needs both.
export const fullySweptDirs = (
  deleted: Session[],
  all: Session[],
): string[] => {
  // compare by key, not object identity — `all` may hold fresh copies of
  // the same sessions if the list reloaded since the batch was captured
  const deletedKeys = new Set(deleted.map(sessionKey))
  const dirs = [
    ...new Set(deleted.filter((s) => s.type === "code").map((s) => s.dir)),
  ]
  return dirs.filter(
    (dir) => !all.some((s) => s.dir === dir && !deletedKeys.has(sessionKey(s))),
  )
}

export const deleteSessions = (
  targets: Session[],
  all: Session[],
  force = false,
): { deleted: Session[]; kept: Session[]; keptRecent: number } => {
  const deleted: Session[] = []
  const kept: Session[] = []
  let keptRecent = 0
  for (const s of targets) {
    const outcome = deleteSession(s, force)
    if (outcome === "done") deleted.push(s)
    else {
      kept.push(s)
      if (outcome === "live-recent") keptRecent++
    }
  }
  for (const dir of fullySweptDirs(deleted, all)) {
    const claudeProjectDir = deleted.find(
      (s) => s.dir === dir,
    )!.claudeProjectDir
    if (claudeProjectDir && existsSync(claudeProjectDir)) {
      // `all` is a snapshot — a session created since it loaded would be
      // invisible to fullySweptDirs. Re-check the disk before sweeping;
      // our own transcripts are already gone, so any .jsonl left is foreign.
      let remaining = false
      try {
        remaining = readdirSync(claudeProjectDir).some((f) =>
          f.endsWith(".jsonl"),
        )
      } catch {}
      if (remaining) continue
      try {
        trashPath(claudeProjectDir)
      } catch {}
    }
    removeFromClaudeJson(dir)
    removeSessionLabel(dir)
  }
  return { deleted, kept, keptRecent }
}

const ensureClaudeJsonProject = (dir: string) => {
  try {
    const json = JSON.parse(readFileSync(CLAUDE_JSON, "utf8"))
    if (!json.projects) json.projects = {}
    if (!json.projects[dir]) {
      json.projects[dir] = {}
      writeFileSync(CLAUDE_JSON, JSON.stringify(json, null, 2))
    }
  } catch {}
}

export type MoveAnalysis = { lineCount: number; embeddedRefs: number }

const ANALYSIS_SLICE = 4 * 1024 * 1024

// Hands the event loop back between slices, so keys keep working on a large
// transcript.
export const analyzeSessionMove = async (
  sessionId: string,
  fromDir: string,
): Promise<MoveAnalysis> => {
  try {
    const content = await readFile(
      join(CLAUDE_PROJECTS, toProjectDirName(fromDir), `${sessionId}.jsonl`),
    )
    let lineCount = 0
    let embeddedRefs = 0
    let sliceStart = 0
    for (let start = 0; start < content.length;) {
      const newline = content.indexOf("\n", start)
      const end = newline === -1 ? content.length : newline
      const line = content.toString("utf8", start, end)
      start = end + 1
      if (start - sliceStart > ANALYSIS_SLICE) {
        sliceStart = start
        await nextTurn()
      }
      if (!line.trim()) continue
      lineCount++
      const occurrences = line.split(fromDir).length - 1
      let cwd: unknown
      try {
        cwd = JSON.parse(line).cwd
      } catch {}
      embeddedRefs += Math.max(0, occurrences - (cwd === fromDir ? 1 : 0))
    }
    return { lineCount, embeddedRefs }
  } catch {
    return { lineCount: 0, embeddedRefs: 0 }
  }
}

export const moveSession = (
  sessionId: string,
  fromDir: string,
  toDir: string,
): { ok: boolean; error?: string } => {
  if (toDir === fromDir)
    return { ok: false, error: "destination is the same as the source" }
  try {
    const fromProjectDir = join(CLAUDE_PROJECTS, toProjectDirName(fromDir))
    const toProjectDir = join(CLAUDE_PROJECTS, toProjectDirName(toDir))
    const srcPath = join(fromProjectDir, `${sessionId}.jsonl`)
    const destPath = join(toProjectDir, `${sessionId}.jsonl`)
    if (!existsSync(srcPath))
      return { ok: false, error: "source session not found" }
    if (existsSync(destPath))
      return {
        ok: false,
        error: "a session with this id already exists at the destination",
      }

    const rewritten = readFileSync(srcPath, "utf8")
      .split("\n")
      .map((line) => {
        if (!line.trim()) return line
        try {
          const obj = JSON.parse(line)
          if (obj.cwd === fromDir) obj.cwd = toDir
          return JSON.stringify(obj)
        } catch {
          return line
        }
      })
      .join("\n")

    mkdirSync(toDir, { recursive: true })
    mkdirSync(toProjectDir, { recursive: true })
    writeFileSync(destPath, rewritten)
    trashPath(srcPath)

    ensureClaudeJsonProject(toDir)

    const remaining = existsSync(fromProjectDir)
      ? readdirSync(fromProjectDir).filter((f) => f.endsWith(".jsonl"))
      : []
    if (!remaining.length) {
      removeFromClaudeJson(fromDir)
      if (existsSync(fromProjectDir)) {
        try {
          trashPath(fromProjectDir)
        } catch {}
      }
    }

    return { ok: true }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
