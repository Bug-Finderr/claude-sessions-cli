// Finds and removes everything Claude Code (v2.1.220) keeps for a session.
import { spawnSync } from "child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs"
import { basename, dirname, join, sep } from "path"

export type ClaudeEnv = { configDir: string; claudeJsonPath: string }
export type Artifact = { path: string; store: string }
export type DeleteOutcome =
  "done" | "running" | "recent" | "failed" | "too long"

const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
const UUID_RE = new RegExp(`^${UUID}$`)
// At most one extension: anything looser takes files people made, such as
// notes-about-<uuid>.txt or <uuid>.jsonl.bak.
const ARTIFACT_RE = new RegExp(
  `^(?:security_warnings_state_)?(${UUID})(?:-agent-${UUID})?(?:\\.[a-z0-9]+)?$`,
)
// Known to be named after sessions. Other folders count when a session is
// deleted, but nothing in them is ever called a leftover.
const STORES = new Set([
  "projects",
  "file-history",
  "tasks",
  "session-env",
  "image-cache",
  "debug",
  "security",
  "todos",
  "jobs",
])
const PEOPLES_OWN = new Set([
  "agents",
  "backups",
  "commands",
  "hooks",
  "memory",
  "plans",
  "plugins",
  "skills",
  "worktrees",
])

// Files can still change without a running process to show for it: background
// sessions leave no marker.
const RECENT_MS = 15 * 60_000

const list = (...path: string[]) => {
  try {
    return readdirSync(join(...path))
  } catch {
    return []
  }
}

export const readJson = (path: string): any => {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

export const findArtifacts = (dir: string): Map<string, Artifact[]> => {
  const found = new Map<string, Artifact[]>()
  const add = (id: string | undefined, store: string, path: string) => {
    if (id) found.set(id, [...(found.get(id) ?? []), { path, store }])
  }

  const projects = join(dir, "projects")
  for (const project of list(projects))
    for (const name of list(projects, project))
      if (name.endsWith(".jsonl") || UUID_RE.test(name))
        add(basename(name, ".jsonl"), "projects", join(projects, project, name))

  for (const name of list(dir, "jobs")) {
    const job = join(dir, "jobs", name)
    const state = readJson(join(job, "state.json"))
    // After /clear the job goes on under another session.
    add(state?.resumeSessionId ?? state?.sessionId, "jobs", job)
    // The job belongs to the fork, only the copy in it is this session's.
    const copy = join(job, "tmp", "parent-transcript.jsonl")
    if (existsSync(copy)) add(state?.forkParentSessionId, "fork", copy)
  }

  const insights = ["facets", "session-meta"].map((d) => join("usage-data", d))
  for (const top of [...list(dir), ...insights]) {
    const folder = join(dir, top)
    add(ARTIFACT_RE.exec(top)?.[1], "security", folder)
    if (top === "projects" || top === "jobs" || PEOPLES_OWN.has(top)) continue
    // Not join(), which is slow for the thousands of names in here.
    for (const name of list(folder))
      add(ARTIFACT_RE.exec(name)?.[1], top, folder + sep + name)
  }
  return found
}

const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0)
  } catch (error: any) {
    // It exists, but belongs to someone else.
    return error.code === "EPERM"
  }
}

// From the markers Claude Code writes while it runs. A crash leaves one behind.
export const runningSessions = (dir: string) =>
  new Set<string>(
    list(dir, "sessions")
      .map((name) => readJson(join(dir, "sessions", name)))
      .filter((marker) => marker?.sessionId && isRunning(marker.pid))
      .map((marker) => marker.sessionId),
  )

export const formatBytes = (bytes: number) => {
  const units = ["B", "KB", "MB", "GB"]
  let i = 0
  for (; bytes >= 1024 && i < units.length - 1; i++) bytes /= 1024
  return `${bytes.toFixed(i ? 1 : 0)} ${units[i]}`
}

export const inspectArtifacts = (artifacts: Artifact[]) => {
  let bytes = 0
  let newest = 0
  const visit = (path: string) => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return
    newest = Math.max(newest, stat.mtimeMs)
    if (stat.isDirectory())
      for (const name of list(path)) visit(join(path, name))
    else bytes += stat.size
  }
  for (const { path } of artifacts) visit(path)
  return { bytes, isRecent: newest > Date.now() - RECENT_MS }
}

// What sessions without a transcript left behind.
export const findLeftovers = (dir: string): Artifact[] => {
  const running = runningSessions(dir)
  return [...findArtifacts(dir)]
    .filter(
      ([id, artifacts]) =>
        !running.has(id) && !artifacts.some((a) => a.path.endsWith(".jsonl")),
    )
    .flatMap(([, artifacts]) => artifacts)
    .filter(({ path, store }) => {
      if (!STORES.has(store)) return false
      const stat = statSync(path, { throwIfNoEntry: false })
      return stat && stat.mtimeMs < Date.now() - RECENT_MS
    })
}

const existing = (paths: string[]) => paths.filter((path) => existsSync(path))

const RECYCLE = `
Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($t in ($input | ConvertFrom-Json)) {
  $delete = if (Test-Path -LiteralPath $t -PathType Container) { 'DeleteDirectory' } else { 'DeleteFile' }
  try { [Microsoft.VisualBasic.FileIO.FileSystem]::$delete($t, 'OnlyErrorDialogs', 'SendToRecycleBin') } catch {}
}`

// Beyond this, Windows deletes for good, without a word, and takes everything in
// the same folder along. Such a thing is left where it is.
const MAX_PATH = 259

// Not with `recursive`, which follows links: npm makes some that lead back to the
// folder they are in.
const hasLongPath = (path: string): boolean => {
  if (path.length > MAX_PATH) return true
  try {
    return readdirSync(path, { withFileTypes: true }).some((entry) => {
      const inside = join(path, entry.name)
      return entry.isDirectory() ? hasLongPath(inside) : inside.length > MAX_PATH
    })
  } catch {
    return false
  }
}
export const isTooLong = (path: string) =>
  process.platform === "win32" && hasLongPath(path)

const recycle = (paths: string[]) =>
  spawnSync("powershell", ["-NoProfile", "-Command", RECYCLE], {
    // Escaped, since Windows PowerShell reads stdin in the OEM code page.
    input: JSON.stringify(paths).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  })

// As one entry, because the recycle bin takes 30 ms for each. The end of the
// parent's name is enough to find things, and keeps every path short.
const recycleTogether = (paths: string[], root: string) => {
  const folder = mkdtempSync(join(dirname(root), "deleted-"))
  const moved: [from: string, to: string][] = []
  for (const from of paths)
    try {
      const parent = join(folder, basename(dirname(from)).slice(-20))
      const to = join(parent, basename(from))
      if (existsSync(to)) continue
      mkdirSync(parent, { recursive: true })
      renameSync(from, to)
      moved.push([from, to])
      if (isTooLong(to)) {
        renameSync(to, from)
        moved.pop()
      }
    } catch {}
  // Whatever could not be moved goes on its own.
  recycle([folder, ...existing(paths).filter((path) => !isTooLong(path))])
  if (!existsSync(folder)) return
  for (const [from, to] of moved.reverse()) renameSync(to, from)
  rmSync(folder, { recursive: true })
}

// Moves paths to the OS trash and returns the ones still on disk.
export const trashPaths = (paths: string[], root?: string): string[] => {
  const found = existing(paths)
  if (!found.length) return []
  if (process.platform !== "win32") {
    spawnSync("trash", found)
    // One bad path can stop the rest.
    for (const path of existing(found)) spawnSync("trash", [path])
  } else if (root && (found.length > 20 || found.some(isTooLong)))
    recycleTogether(found, root)
  else recycle(found.filter((path) => !isTooLong(path)))
  return existing(found)
}

const LOCK_STALE_MS = 10_000

// Claude Code edits these files too, and holds a <file>.lock folder meanwhile.
const editFile = (path: string, change: (text: string) => string) => {
  if (!existsSync(path)) return true
  const lock = `${path}.lock`
  const temporary = `${path}.tmp-${process.pid}`
  const giveUp = Date.now() + LOCK_STALE_MS
  for (;;)
    try {
      mkdirSync(lock)
      break
    } catch {
      const held = statSync(lock, { throwIfNoEntry: false })?.mtimeMs
      if (held && Date.now() - held > LOCK_STALE_MS) rmdirSync(lock)
      else if (Date.now() > giveUp) return false
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
    }
  try {
    const before = readFileSync(path, "utf8")
    const after = change(before)
    if (after !== before) {
      // Renamed into place, so a crash cannot leave half a file.
      writeFileSync(temporary, after, { mode: statSync(path).mode })
      renameSync(temporary, path)
    }
    return true
  } catch {
    rmSync(temporary, { force: true })
    return false
  } finally {
    rmdirSync(lock)
  }
}

export const editProjects = (
  path: string,
  change: (projects: Record<string, any>) => void,
) =>
  editFile(path, (text) => {
    const json = JSON.parse(text)
    change((json.projects ??= {}))
    return JSON.stringify(json, null, 2)
  })

const promptOwner = (line: string) => /"sessionId":"([^"]+)"/.exec(line)?.[1]

const historyPath = (env: ClaudeEnv) => join(env.configDir, "history.jsonl")

export const countPrompts = (env: ClaudeEnv, id: string) =>
  existsSync(historyPath(env))
    ? readFileSync(historyPath(env), "utf8")
        .split("\n")
        .filter((line) => promptOwner(line) === id).length
    : 0

const forgetSessions = (env: ClaudeEnv, ids: string[]) => {
  const gone = new Set<string | undefined>(ids)
  const history = editFile(historyPath(env), (text) =>
    text
      .split("\n")
      .filter((line) => !gone.has(promptOwner(line)))
      .join("\n"),
  )
  const projects = editProjects(env.claudeJsonPath, (projects) => {
    for (const entry of Object.values(projects)) {
      if (gone.has(entry.lastSessionId)) delete entry.lastSessionId
      if (gone.has(entry.activeWorktreeSession?.sessionId))
        delete entry.activeWorktreeSession
    }
  })
  return history && projects
}

export const deleteSessionData = (
  ids: string[],
  env: ClaudeEnv,
  force = false,
  remove: typeof trashPaths = trashPaths,
): Map<string, DeleteOutcome> => {
  const artifacts = findArtifacts(env.configDir)
  const running = runningSessions(env.configDir)
  const outcomes = new Map<string, DeleteOutcome>()
  const doomed: string[] = []
  for (const id of new Set(ids))
    if (running.has(id)) outcomes.set(id, "running")
    else if (!force && inspectArtifacts(artifacts.get(id) ?? []).isRecent)
      outcomes.set(id, "recent")
    else doomed.push(id)

  const pathsOf = (id: string) =>
    artifacts.get(id)?.map(({ path }) => path) ?? []
  const left = new Set(remove(doomed.flatMap(pathsOf), env.configDir))
  const leftOf = (id: string) => pathsOf(id).filter((path) => left.has(path))
  // A session that still has its transcript keeps its prompt history.
  const gone = doomed.filter(
    (id) => !leftOf(id).some((path) => path.endsWith(".jsonl")),
  )
  const isForgotten = !gone.length || forgetSessions(env, gone)
  for (const id of doomed)
    outcomes.set(id, isForgotten && !leftOf(id).length ? "done" : "failed")
  return outcomes
}
