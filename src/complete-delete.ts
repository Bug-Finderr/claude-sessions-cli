// Complete per-session deletion for Claude Code's on-disk state.
//
// A session is not just projects/<P>/<uuid>.jsonl — as of Claude Code
// v2.1.220 it leaves artifacts in eleven locations under the config dir
// plus three shared files that need editing rather than deleting:
//
//   projects/*/<uuid>.jsonl        transcript (any project dir, worktrees too)
//   projects/*/<uuid>/             sidecars: subagents/, tool-results/, workflows/
//   file-history/<uuid>/           rewind checkpoints
//   tasks/<uuid>/                  task state
//   security/security_warnings_state_<uuid>.json   (older versions: config root)
//   session-env/<uuid>/
//   image-cache/<uuid>/            pasted images
//   debug/<uuid>.txt
//   todos/<uuid>*.json             legacy layout
//   jobs/<8hex>/                   background jobs whose state.json owns the session
//   <top-level>/<uuid>[.ext]       safety net for layouts newer than this list
//
//   history.jsonl                  prompt lines carry a sessionId field
//   ~/.claude.json                 lastSessionId / activeWorktreeSession per project
//   usage.db                       sessions / turns / processed_files rows
//
// Discovery is separated from deletion so the UI can preview what a delete
// will touch, and everything takes the config dir as input so tests run
// against a throwaway fixture instead of the real ~/.claude.
import { spawnSync } from "child_process"
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs"
import { join } from "path"
import { createRequire } from "module"

// Not a normal import: esbuild's builtin-module list predates node:sqlite,
// so it rewrites `import ... from "node:sqlite"` into a bare "sqlite"
// package import that crashes at startup. require() through createRequire
// is opaque to the bundler and reaches the real builtin.
const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite")

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// A session whose files changed this recently is treated as running even
// without a PID marker: background/workflow sessions never write one.
export const RECENT_ACTIVITY_MS = 15 * 60_000

// Move files/directories to the OS trash. Returns the paths that could NOT
// be trashed instead of throwing, so one locked file doesn't abort the rest.
// Windows spawns ONE PowerShell for the whole batch — process startup and
// Add-Type dominate the cost (~0.5s), per-path recycling is cheap.
export const trashPaths = (paths: string[]): string[] => {
  if (paths.length === 0) return []
  if (process.platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName Microsoft.VisualBasic",
      "$failed = @()",
      "foreach ($t in ($env:TRASH_TARGETS | ConvertFrom-Json)) {",
      "  try {",
      "    if (Test-Path -LiteralPath $t -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($t, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
      "    elseif (Test-Path -LiteralPath $t) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($t, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
      "  } catch { $failed += $t }",
      "}",
      "ConvertTo-Json -InputObject $failed -Compress",
      // joined with newlines: a ";" join would split if/elseif into
      // separate statements and break the script at parse time
    ].join("\n")
    const res = spawnSync("powershell", ["-NoProfile", "-Command", script], {
      env: { ...process.env, TRASH_TARGETS: JSON.stringify(paths) },
    })
    if (res.status !== 0) return paths.filter((p) => existsSync(p))
    try {
      return JSON.parse(res.stdout.toString().trim() || "[]")
    } catch {
      return paths.filter((p) => existsSync(p))
    }
  }
  const res = spawnSync("trash", paths)
  if (res.status === 0) return []
  if (res.status === null)
    // trash CLI not installed (stock Linux, macOS < 14) — nothing was deleted
    return [...paths]
  // partial failure: retry one by one to find out which
  return paths.filter((p) => spawnSync("trash", [p]).status !== 0)
}

export const trashPath = (p: string) => {
  const failed = trashPaths([p])
  if (failed.length > 0)
    throw new Error(`could not move to trash: ${failed[0]}`)
}

export type ClaudeEnv = {
  configDir: string
  claudeJsonPath: string
}

export type Artifact = {
  path: string
  kind: string
  bytes: number
  newestMs: number
}

export type Discovery = {
  artifacts: Artifact[]
  totalBytes: number
  historyLines: number
  claudeJsonRefs: number
  usageDbRows: number
  live: boolean
  // "marker": a running process owns it — hard block. "recent": only the
  // activity heuristic fired, which can't tell "running" from "exited
  // seconds ago" — deletable with force.
  liveKind?: "marker" | "recent"
}

export type DeleteResult = {
  status: "done" | "live" | "failed"
  // set on a "live" refusal: which guard fired, freshly evaluated
  liveKind?: "marker" | "recent"
  removed: string[]
  failed: string[]
  historyLinesRemoved: number
  claudeJsonEdited: boolean
  usageDb: "cleaned" | "skipped" | "none"
}

export const formatBytes = (n: number) => {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
}

const safeStat = (p: string) => {
  try {
    return statSync(p)
  } catch {
    return null
  }
}

// Total size AND newest mtime in one walk — the mtime doubles as the
// liveness signal for marker-less running sessions.
const statsOf = (p: string): { bytes: number; newestMs: number } => {
  const st = safeStat(p)
  if (!st) return { bytes: 0, newestMs: 0 }
  let bytes = st.isDirectory() ? 0 : st.size
  let newestMs = st.mtimeMs
  if (st.isDirectory()) {
    try {
      for (const e of readdirSync(p)) {
        const child = statsOf(join(p, e))
        bytes += child.bytes
        if (child.newestMs > newestMs) newestMs = child.newestMs
      }
    } catch {}
  }
  return { bytes, newestMs }
}

const listDirs = (p: string) => {
  try {
    return readdirSync(p, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
  } catch {
    return []
  }
}

const listEntries = (p: string) => {
  try {
    return readdirSync(p)
  } catch {
    return []
  }
}

const readJson = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, "utf8"))
  } catch {
    return null
  }
}

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e: any) {
    // EPERM means the process exists but belongs to someone else
    return e?.code === "EPERM"
  }
}

// Session UUIDs of live Claude Code processes, from the PID markers the CLI
// writes while running. A marker whose pid is dead is a leftover from a
// crash — Claude Code itself sweeps those on next launch, so ignore it
// rather than blocking deletion forever.
const markerLiveIds = (configDir: string) => {
  const ids = new Set<string>()
  for (const f of listEntries(join(configDir, "sessions"))) {
    const marker = readJson(join(configDir, "sessions", f))
    if (typeof marker?.sessionId !== "string") continue
    if (typeof marker.pid === "number" && !pidAlive(marker.pid)) continue
    ids.add(marker.sessionId)
  }
  return ids
}

// Top-level dirs the safety-net scan must not treat as per-session storage:
// either not session-keyed or already handled explicitly above it.
const SCAN_SKIP = new Set([
  "projects",
  "plugins",
  "sessions",
  "shell-snapshots",
  "paste-cache",
  "plans",
  "backups",
  "agents",
  "jobs",
  "worktrees",
  "memory",
  "statsig",
  "commands",
  "skills",
  "hooks",
  "ide",
  "local",
  "file-history",
  "tasks",
  "session-env",
  "image-cache",
  "debug",
  "security",
  "todos",
])

const historyNeedle = (sessionId: string) => `"sessionId":"${sessionId}"`

const countHistoryLines = (env: ClaudeEnv, sessionId: string) => {
  const p = join(env.configDir, "history.jsonl")
  if (!existsSync(p)) return 0
  let count = 0
  for (const line of readFileSync(p, "utf8").split("\n"))
    if (line.includes(historyNeedle(sessionId))) count++
  return count
}

const claudeJsonRefCount = (env: ClaudeEnv, sessionId: string) => {
  const json = readJson(env.claudeJsonPath)
  if (!json?.projects) return 0
  let count = 0
  for (const entry of Object.values<any>(json.projects)) {
    if (entry?.lastSessionId === sessionId) count++
    if (entry?.activeWorktreeSession?.sessionId === sessionId) count++
  }
  return count
}

const usageDbRowCount = (env: ClaudeEnv, sessionId: string) => {
  const p = join(env.configDir, "usage.db")
  if (!existsSync(p)) return 0
  try {
    const db = new DatabaseSync(p, { readOnly: true })
    try {
      const one = (sql: string) =>
        (db.prepare(sql).get(sessionId) as { n: number }).n
      return (
        one("SELECT COUNT(*) n FROM sessions WHERE session_id = ?") +
        one("SELECT COUNT(*) n FROM turns WHERE session_id = ?")
      )
    } finally {
      db.close()
    }
  } catch {
    return 0
  }
}

export const discoverSession = (
  sessionId: string,
  env: ClaudeEnv,
  now: number = Date.now(),
): Discovery => {
  if (!UUID_RE.test(sessionId))
    throw new Error(`not a session UUID: ${sessionId}`)
  const dir = env.configDir
  const artifacts: Artifact[] = []
  const seen = new Set<string>()
  const add = (p: string, kind: string) => {
    if (seen.has(p) || !existsSync(p)) return
    seen.add(p)
    artifacts.push({ path: p, kind, ...statsOf(p) })
  }

  // Transcripts and sidecar dirs can live under ANY project dir: sessions
  // that entered a worktree leave sidecars under that project's dir too.
  for (const project of listDirs(join(dir, "projects"))) {
    add(join(dir, "projects", project, `${sessionId}.jsonl`), "transcript")
    add(join(dir, "projects", project, sessionId), "sidecar")
  }

  add(join(dir, "file-history", sessionId), "checkpoints")
  add(join(dir, "tasks", sessionId), "tasks")
  add(join(dir, "session-env", sessionId), "session-env")
  add(join(dir, "image-cache", sessionId), "images")
  add(join(dir, "debug", `${sessionId}.txt`), "debug log")
  // Current versions keep this under security/, older ones at the root.
  add(
    join(dir, "security", `security_warnings_state_${sessionId}.json`),
    "security state",
  )
  add(join(dir, `security_warnings_state_${sessionId}.json`), "security state")
  for (const f of listEntries(join(dir, "todos")))
    if (f.startsWith(sessionId)) add(join(dir, "todos", f), "todos")

  // Background jobs are keyed by the first 8 hex chars; ownership lives in
  // state.json. A job that FORKED off this session keeps a full copy of the
  // parent transcript in tmp/ — remove just that copy, not the fork's job.
  for (const job of listDirs(join(dir, "jobs"))) {
    const state = readJson(join(dir, "jobs", job, "state.json"))
    if (!state) continue
    if (state.sessionId === sessionId) add(join(dir, "jobs", job), "job")
    else if (state.forkParentSessionId === sessionId)
      add(join(dir, "jobs", job, "tmp", "parent-transcript.jsonl"), "job fork copy")
  }

  // Safety net for artifact types newer than the list above: entries named
  // exactly after the uuid, or uuid + ONE extension, one level under
  // unrecognised top-level dirs. Anything looser eats user-made files —
  // a contains() match takes notes-about-<uuid>.txt, and even a
  // startsWith(uuid + ".") match takes a <uuid>.jsonl.bak backup.
  const artifactName = new RegExp(`^${sessionId}(\\.[a-z0-9]+)?$`, "i")
  for (const top of listDirs(dir)) {
    if (SCAN_SKIP.has(top)) continue
    for (const entry of listEntries(join(dir, top)))
      if (artifactName.test(entry)) add(join(dir, top, entry), `other (${top})`)
  }

  const liveKind = markerLiveIds(dir).has(sessionId)
    ? ("marker" as const)
    : artifacts.some((a) => a.newestMs > now - RECENT_ACTIVITY_MS)
      ? ("recent" as const)
      : undefined

  return {
    artifacts,
    totalBytes: artifacts.reduce((sum, a) => sum + a.bytes, 0),
    historyLines: countHistoryLines(env, sessionId),
    claudeJsonRefs: claudeJsonRefCount(env, sessionId),
    usageDbRows: usageDbRowCount(env, sessionId),
    live: liveKind !== undefined,
    liveKind,
  }
}

// Atomic write: tmp file + rename, so a crash mid-write can never leave the
// target truncated. The tmp file is cleaned up on failure.
const atomicWrite = (p: string, content: string) => {
  const tmp = `${p}.tmp-${process.pid}`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, p)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

const filterHistory = (env: ClaudeEnv, sessionId: string) => {
  const p = join(env.configDir, "history.jsonl")
  if (!existsSync(p)) return 0
  const needle = historyNeedle(sessionId)
  const lines = readFileSync(p, "utf8").split("\n")
  const kept = lines.filter((l) => !l.includes(needle))
  const removed = lines.length - kept.length
  if (removed > 0) atomicWrite(p, kept.join("\n"))
  return removed
}

const stripClaudeJsonRefs = (env: ClaudeEnv, sessionId: string) => {
  const raw = (() => {
    try {
      return readFileSync(env.claudeJsonPath, "utf8")
    } catch {
      return null
    }
  })()
  if (!raw) return false
  let json: any
  try {
    json = JSON.parse(raw)
  } catch {
    return false
  }
  if (!json?.projects) return false
  let changed = false
  for (const entry of Object.values<any>(json.projects)) {
    if (entry?.lastSessionId === sessionId) {
      delete entry.lastSessionId
      changed = true
    }
    if (entry?.activeWorktreeSession?.sessionId === sessionId) {
      delete entry.activeWorktreeSession
      changed = true
    }
  }
  if (changed)
    atomicWrite(
      env.claudeJsonPath,
      JSON.stringify(json, null, raw.startsWith("{\n") ? 2 : undefined),
    )
  return changed
}

const cleanUsageDb = (
  env: ClaudeEnv,
  sessionId: string,
): DeleteResult["usageDb"] => {
  const p = join(env.configDir, "usage.db")
  if (!existsSync(p)) return "none"
  try {
    const db = new DatabaseSync(p)
    try {
      db.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId)
      db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId)
      db.prepare("DELETE FROM processed_files WHERE path LIKE ?").run(
        `%${sessionId}%`,
      )
    } finally {
      db.close()
    }
    return "cleaned"
  } catch {
    // Locked by a running Claude Code — rows are only stale stats, skip.
    return "skipped"
  }
}

export const deleteSessionData = (
  sessionId: string,
  env: ClaudeEnv,
  remove: (paths: string[]) => string[] = trashPaths,
  // force overrides the recent-activity heuristic (a session exited moments
  // ago looks identical to a running one) but never a live PID marker
  force = false,
): DeleteResult => {
  const disc = discoverSession(sessionId, env)
  if (disc.liveKind === "marker" || (disc.liveKind === "recent" && !force))
    return {
      status: "live",
      liveKind: disc.liveKind,
      removed: [],
      failed: [],
      historyLinesRemoved: 0,
      claudeJsonEdited: false,
      usageDb: "none",
    }
  const paths = disc.artifacts.map((a) => a.path)
  const failed = remove(paths).filter((p) => existsSync(p))
  const removed = paths.filter((p) => !failed.includes(p))

  // Shared files are only edited once every artifact is gone: on a system
  // where deletion itself fails (e.g. no trash CLI), stripping history
  // lines and usage rows would silently destroy records of a session whose
  // files all still exist.
  let historyLinesRemoved = 0
  let claudeJsonEdited = false
  let usageDb: DeleteResult["usageDb"] = "none"
  let sharedOk = true
  if (failed.length === 0) {
    try {
      historyLinesRemoved = filterHistory(env, sessionId)
    } catch {
      sharedOk = false
    }
    try {
      claudeJsonEdited = stripClaudeJsonRefs(env, sessionId)
    } catch {
      sharedOk = false
    }
    usageDb = cleanUsageDb(env, sessionId)
  }

  return {
    status: failed.length === 0 && sharedOk ? "done" : "failed",
    removed,
    failed,
    historyLinesRemoved,
    claudeJsonEdited,
    usageDb,
  }
}

export type OrphanArtifact = Artifact & { sessionId: string }

// UUID-keyed artifacts whose session has no transcript anywhere — leftovers
// from partial deletions (Claude Code's own age sweep is known to orphan
// session-env, and most tools only ever remove the .jsonl). Anything
// written recently is skipped: it may belong to a session that simply
// hasn't flushed its transcript yet.
export const findOrphanArtifacts = (
  env: ClaudeEnv,
  now: number = Date.now(),
): OrphanArtifact[] => {
  const dir = env.configDir
  const transcripts = new Set<string>()
  for (const project of listDirs(join(dir, "projects")))
    for (const f of listEntries(join(dir, "projects", project)))
      if (f.endsWith(".jsonl") && UUID_RE.test(f.slice(0, -6)))
        transcripts.add(f.slice(0, -6).toLowerCase())
  const live = markerLiveIds(dir)
  const orphans: OrphanArtifact[] = []
  const check = (p: string, uuid: string, kind: string) => {
    const id = uuid.toLowerCase()
    if (!UUID_RE.test(uuid) || transcripts.has(id) || live.has(uuid)) return
    const stats = statsOf(p)
    if (stats.newestMs > now - RECENT_ACTIVITY_MS) return
    orphans.push({ path: p, kind, sessionId: uuid, ...stats })
  }

  for (const [sub, kind] of [
    ["file-history", "checkpoints"],
    ["tasks", "tasks"],
    ["session-env", "session-env"],
    ["image-cache", "images"],
  ] as const)
    for (const entry of listEntries(join(dir, sub)))
      check(join(dir, sub, entry), entry, kind)

  for (const f of listEntries(join(dir, "debug")))
    if (f.endsWith(".txt")) check(join(dir, "debug", f), f.slice(0, -4), "debug log")
  for (const f of listEntries(join(dir, "security"))) {
    const m = f.match(/^security_warnings_state_(.+)\.json$/)
    if (m) check(join(dir, "security", f), m[1], "security state")
  }
  for (const job of listDirs(join(dir, "jobs"))) {
    const id = readJson(join(dir, "jobs", job, "state.json"))?.sessionId
    if (typeof id === "string") check(join(dir, "jobs", job), id, "job")
  }
  // Sidecar dirs with no transcript next to them or anywhere else
  // (left behind by worktree sessions and jsonl-only deleters).
  for (const project of listDirs(join(dir, "projects")))
    for (const entry of listDirs(join(dir, "projects", project)))
      check(join(dir, "projects", project, entry), entry, "sidecar")

  return orphans
}
