// Domain layer: where sessions live on disk and what we do to them.
// UI lives in index.tsx, the deletion engine in complete-delete.ts.
import { readdir, stat } from "fs/promises"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "fs"
import { basename, join, sep } from "path"
import { homedir } from "os"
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
}

export type CleanItem = {
  label: string
  reason: string
  execute: () => void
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
    if (!json.projects) return
    // remove every spelling variant of the dir, not just the exact key
    const key = projectCollisionKey(dir)
    let changed = false
    for (const k of Object.keys(json.projects))
      if (projectCollisionKey(k) === key) {
        delete json.projects[k]
        changed = true
      }
    if (changed) writeFileSync(CLAUDE_JSON, JSON.stringify(json, null, 2))
  } catch {}
}

export const toProjectDirName = (absPath: string) =>
  absPath.replace(/[^a-zA-Z0-9]/g, "-")

// Several spellings of one folder (D:/x, D:\x, d:/x) all collapse to the
// same dir under projects/ — treat them as one project. Windows filesystems
// compare case-insensitively; elsewhere the dir name is exact.
const projectCollisionKey = (cwd: string) => {
  const name = toProjectDirName(cwd)
  return process.platform === "win32" ? name.toLowerCase() : name
}

// Splits .claude.json project keys into one canonical spelling per project
// (the entry with the richest record — the one Claude Code actually uses)
// and the redundant spelling variants tools left behind.
export const canonicalProjects = (
  projects: Record<string, unknown>,
): { keep: string[]; drop: string[] } => {
  const groups = new Map<string, string[]>()
  for (const cwd of Object.keys(projects)) {
    const key = projectCollisionKey(cwd)
    const group = groups.get(key) ?? []
    group.push(cwd)
    groups.set(key, group)
  }
  const keep: string[] = []
  const drop: string[] = []
  const richness = (cwd: string) =>
    Object.keys((projects[cwd] as object) ?? {}).length
  for (const cwds of groups.values()) {
    const best = cwds.reduce((a, b) => (richness(b) > richness(a) ? b : a))
    keep.push(best)
    for (const cwd of cwds) if (cwd !== best) drop.push(cwd)
  }
  return { keep, drop }
}

const normaliseSessionText = (value: string) =>
  value
    .trim()
    .replace(/^#+\s+/, "")
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 200)

export const readFirstPrompt = (filePath: string): string => {
  try {
    const content = readFileSync(filePath, "utf8")
    const lines = content.split("\n")
    let count = 0
    for (const line of lines) {
      if (!line.trim()) continue
      if (++count > 200) break
      try {
        const obj = JSON.parse(line)
        if (
          obj.type === "user" &&
          typeof obj.message?.content === "string" &&
          !obj.message.content.startsWith("<") &&
          !obj.message.content.includes("tool_use_id")
        ) {
          return normaliseSessionText(obj.message.content)
        }
      } catch {}
    }
  } catch {}
  return ""
}

const readSessionTitle = (filePath: string): string => {
  try {
    const content = readFileSync(filePath, "utf8")
    const lines = content.split("\n")
    let title = ""
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)
        if (obj.type !== "custom-title") continue
        const value =
          obj.customTitle ?? obj.sessionTitle ?? obj.title ?? obj.name
        if (typeof value === "string" && value.trim()) {
          title = normaliseSessionText(value)
        }
      } catch {}
    }
    return title
  } catch {}
  return ""
}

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

export const loadSessions = async (): Promise<Session[]> => {
  const sessions: Session[] = []

  if (existsSync(CLAUDE_JSON)) {
    try {
      // spelling variants of one folder share a projects/ dir — loading
      // each variant would list the same transcripts twice
      const projectPaths = canonicalProjects(
        JSON.parse(readFileSync(CLAUDE_JSON, "utf8")).projects ?? {},
      ).keep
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
                  const mtime = (await stat(jsonlPath)).mtimeMs / 1000
                  const sessionId = f.replace(".jsonl", "")
                  const firstPrompt =
                    type === "code" ? readFirstPrompt(jsonlPath) : ""
                  const title =
                    type === "code" ? readSessionTitle(jsonlPath) : ""
                  sessions.push({
                    dir: cwd,
                    label: buildSessionLabel(title, firstPrompt, projectLabel),
                    title: title || undefined,
                    prompt: firstPrompt || undefined,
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
      s.title = undefined
      s.prompt = undefined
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

  return sessions.sort((a, b) => b.mtime - a.mtime)
}

export const findCleanItems = async (): Promise<CleanItem[]> => {
  const items: CleanItem[] = []

  if (!existsSync(CLAUDE_JSON)) return items

  let projects: Record<string, unknown> = {}
  try {
    projects = JSON.parse(readFileSync(CLAUDE_JSON, "utf8")).projects ?? {}
  } catch {
    return items
  }

  const { keep: projectPaths, drop } = canonicalProjects(projects)

  // redundant spelling variants of a project (D:\x next to D:/x) — junk
  // entries some tool wrote; the canonical one keeps all the real config
  for (const cwd of drop)
    items.push({
      label: cwd.replace(HOME, "~"),
      reason: "duplicate project entry",
      execute: () => {
        const json = JSON.parse(readFileSync(CLAUDE_JSON, "utf8"))
        delete json.projects?.[cwd]
        writeFileSync(CLAUDE_JSON, JSON.stringify(json, null, 2))
      },
    })

  for (const cwd of projectPaths) {
    const projectDir = join(CLAUDE_PROJECTS, toProjectDirName(cwd))
    const shortCwd = cwd.replace(HOME, "~")

    if (!existsSync(cwd)) {
      items.push({
        label: shortCwd,
        reason: "ghost (directory deleted)",
        execute: () => {
          removeFromClaudeJson(cwd)
          if (existsSync(projectDir)) trashPath(projectDir)
        },
      })
      continue
    }

    if (!existsSync(projectDir)) {
      items.push({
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
          label: shortCwd,
          reason: "no history",
          execute: () => {
            removeFromClaudeJson(cwd)
            trashPath(projectDir)
          },
        })
    } catch {}
  }

  if (existsSync(CLAUDE_PROJECTS)) {
    // compare like the filesystem does — a dir created by a lowercase
    // spelling variant must not read as orphaned history
    const norm = (name: string) =>
      process.platform === "win32" ? name.toLowerCase() : name
    const knownDirNames = new Set(
      Object.keys(projects).map((c) => norm(toProjectDirName(c))),
    )
    try {
      for (const dir of await readdir(CLAUDE_PROJECTS)) {
        if (!knownDirNames.has(norm(dir))) {
          const fullPath = join(CLAUDE_PROJECTS, dir)
          items.push({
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
    // an entry may already exist under another spelling of the same
    // folder — adding ours would create a duplicate project
    const key = projectCollisionKey(dir)
    const exists = Object.keys(json.projects).some(
      (k) => projectCollisionKey(k) === key,
    )
    if (!exists) {
      json.projects[dir] = {}
      writeFileSync(CLAUDE_JSON, JSON.stringify(json, null, 2))
    }
  } catch {}
}

export const analyzeSessionMove = (
  sessionId: string,
  fromDir: string,
): { lineCount: number; embeddedRefs: number } => {
  try {
    const srcPath = join(
      CLAUDE_PROJECTS,
      toProjectDirName(fromDir),
      `${sessionId}.jsonl`,
    )
    const lines = readFileSync(srcPath, "utf8")
      .split("\n")
      .filter((l) => l.trim())
    let embeddedRefs = 0
    for (const line of lines) {
      const occurrences = line.split(fromDir).length - 1
      let cwd: unknown
      try {
        cwd = JSON.parse(line).cwd
      } catch {}
      embeddedRefs += Math.max(0, occurrences - (cwd === fromDir ? 1 : 0))
    }
    return { lineCount: lines.length, embeddedRefs }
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
