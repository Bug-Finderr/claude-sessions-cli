// Finds and removes everything Claude Code (v2.1.220) keeps for a session.
import { spawnSync } from "child_process"
import {
  existsSync,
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
export type DeleteOutcome = "done" | "running" | "recent" | "failed"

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
    if (!id) return
    const artifacts = found.get(id)
    if (artifacts) artifacts.push({ path, store })
    else found.set(id, [{ path, store }])
  }

  const projects = join(dir, "projects")
  for (const project of list(projects))
    for (const name of list(projects, project))
      if (name.endsWith(".jsonl") || UUID_RE.test(name))
        add(
          name.replace(/\.jsonl$/, ""),
          "projects",
          join(projects, project, name),
        )

  for (const name of list(dir, "jobs")) {
    const job = join(dir, "jobs", name)
    const state = readJson(join(job, "state.json"))
    add(state?.sessionId, "jobs", job)
    // The job belongs to the fork, only the copy in it is this session's.
    const copy = join(job, "tmp", "parent-transcript.jsonl")
    if (existsSync(copy)) add(state?.forkParentSessionId, "fork", copy)
  }

  for (const top of list(dir)) {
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

const statsOf = (path: string): { bytes: number; newest: number } => {
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat) return { bytes: 0, newest: 0 }
  if (!stat.isDirectory()) return { bytes: stat.size, newest: stat.mtimeMs }
  return list(path)
    .map((name) => statsOf(join(path, name)))
    .reduce(
      (sum, { bytes, newest }) => ({
        bytes: sum.bytes + bytes,
        newest: Math.max(sum.newest, newest),
      }),
      { bytes: 0, newest: stat.mtimeMs },
    )
}

export const formatBytes = (bytes: number) => {
  const units = ["B", "KB", "MB", "GB"]
  let i = 0
  for (; bytes >= 1024 && i < units.length - 1; i++) bytes /= 1024
  return `${bytes.toFixed(i ? 1 : 0)} ${units[i]}`
}

export const inspectArtifacts = (artifacts: Artifact[]) => {
  const stats = artifacts.map(({ path }) => statsOf(path))
  return {
    bytes: stats.reduce((sum, { bytes }) => sum + bytes, 0),
    isRecent: stats.some(({ newest }) => newest > Date.now() - RECENT_MS),
  }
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

const RECYCLE = `
Add-Type -AssemblyName Microsoft.VisualBasic
foreach ($t in ($input | ConvertFrom-Json)) {
  try {
    if (Test-Path -LiteralPath $t -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($t, 'OnlyErrorDialogs', 'SendToRecycleBin') }
    else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($t, 'OnlyErrorDialogs', 'SendToRecycleBin') }
  } catch {}
}`

const recycle = (paths: string[]) =>
  spawnSync("powershell", ["-NoProfile", "-Command", RECYCLE], {
    // Escaped, since Windows PowerShell reads stdin in the OEM code page.
    input: JSON.stringify(paths).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  })

// Beyond this, Windows deletes for good, without a word, and takes everything in
// the same folder along.
const MAX_PATH = 259

const isTooLong = (path: string) => {
  try {
    return readdirSync(path, { recursive: true }).some(
      (name) => path.length + name.length >= MAX_PATH,
    )
  } catch {
    return path.length > MAX_PATH
  }
}

// As one entry, because the recycle bin takes 30 ms for each. The end of the
// parent's name is enough to find things, and keeps every path short.
const recycleTogether = (paths: string[], root: string) => {
  const folder = mkdtempSync(join(dirname(root), "deleted-"))
  const moved: [from: string, to: string][] = []
  const stuck: string[] = []
  for (const from of paths)
    try {
      const parent = join(folder, basename(dirname(from)).slice(-20))
      const to = join(parent, basename(from))
      if (existsSync(to)) throw new Error("taken")
      if (!existsSync(parent)) mkdirSync(parent)
      renameSync(from, to)
      moved.push([from, to])
      if (!isTooLong(to)) continue
      renameSync(to, from)
      moved.pop()
      stuck.push(from)
    } catch {
      stuck.push(from)
    }
  recycle([folder, ...stuck])
  if (!existsSync(folder)) return
  for (const [from, to] of moved.reverse()) renameSync(to, from)
  rmSync(folder, { recursive: true })
}

// Moves paths to the OS trash and returns the ones still on disk.
export const trashPaths = (paths: string[], root?: string): string[] => {
  const left = () => paths.filter((path) => existsSync(path))
  if (!left().length) return []
  if (process.platform !== "win32") {
    spawnSync("trash", paths)
    // One bad path can stop the rest.
    for (const path of left()) spawnSync("trash", [path])
  } else if (root && (paths.length > 20 || paths.some(isTooLong)))
    recycleTogether(paths, root)
  else recycle(left())
  return left()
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
  const doomed = new Map<string, string[]>()
  for (const id of ids) {
    const own = artifacts.get(id) ?? []
    if (running.has(id)) outcomes.set(id, "running")
    else if (!force && inspectArtifacts(own).isRecent)
      outcomes.set(id, "recent")
    else
      doomed.set(
        id,
        own.map(({ path }) => path),
      )
  }

  const left = new Set(remove([...doomed.values()].flat(), env.configDir))
  const gone = [...doomed.keys()].filter(
    (id) => !doomed.get(id)!.some((path) => left.has(path)),
  )
  // Only once the files are gone: a session that is still there keeps its
  // prompt history.
  const isForgotten = !gone.length || forgetSessions(env, gone)
  for (const id of doomed.keys())
    outcomes.set(id, isForgotten && gone.includes(id) ? "done" : "failed")
  return outcomes
}
