// Where sessions live on disk and what we do to them. The screens are in app.tsx.
import { cp, readdir, readFile, stat } from "fs/promises"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "fs"
import { basename, dirname, join, relative, resolve, sep } from "path"
import { homedir } from "os"
import { setImmediate as nextTurn } from "timers/promises"
import type { CleanItem } from "./clean"
import {
  countPrompts,
  deleteSessionData,
  editProjects,
  findArtifacts,
  findLeftovers,
  inspectArtifacts,
  isTooLong,
  readJson,
  runningSessions,
  trashPaths,
} from "./complete-delete"
import type { DeleteOutcome } from "./complete-delete"
import { knownMeta, readCwds } from "./transcripts"
import type { TranscriptFile, TranscriptMeta } from "./transcripts"

export const HOME = homedir()
const DEFAULT_CONFIG_DIR = join(HOME, ".claude")

// The same profile as Claude Code itself. A resumed session inherits our
// environment, so it lands there too.
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || DEFAULT_CONFIG_DIR

const CLAUDE_PROJECTS = join(CONFIG_DIR, "projects")
// Only the default profile keeps this file outside its config dir. The
// ~/.claude/.claude.json that also exists is an empty decoy.
export const CLAUDE_JSON = join(
  CONFIG_DIR === DEFAULT_CONFIG_DIR ? HOME : CONFIG_DIR,
  ".claude.json",
)

const CLAUDE_ENV = { configDir: CONFIG_DIR, claudeJsonPath: CLAUDE_JSON }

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
  hasClaudeMd?: boolean
  pinned?: boolean
  tag?: string
  // Set until the transcript has been read: title and prompt are still unknown.
  unread?: TranscriptFile
}

export const sessionKey = (session: Session) =>
  `${session.dir}\0${session.sessionId ?? ""}`

// Names, pins and tags go by chat folder, or by session outside of those: every
// session in the home folder shares that one.
export const stateKey = ({ dir, sessionId }: Session) =>
  sessionId && !isManagedChatDir(dir) ? sessionId : dir

// Ours to bin. A session run from the home folder is a chat too, and binning
// its folder would bin everything.
export const isManagedChatDir = (dir: string) =>
  resolve(dir).startsWith(CHATS_DIR + sep)

// Claude Code writes Windows paths with either slash; resolve() settles on one.
export const shortPath = (dir: string) => resolve(dir).replace(HOME, "~")

export const kebabLabel = (dir: string) => basename(dir) || dir

const humanLabel = (dir: string) =>
  kebabLabel(dir)
    .replace(/^[._-]+/, "")
    .replace(/[-_]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase())

// Shared, because making one for each session is most of the work of listing them.
const DAY_MONTH = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
})

const timeAgo = (mtime: number) => {
  const diff = Date.now() / 1000 - mtime
  const m = Math.floor(diff / 60)
  const h = Math.floor(diff / 3600)
  const d = Math.floor(diff / 86400)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m`
  if (h < 24) return `${h}h`
  if (d === 1) return "yesterday"
  if (d < 7) return `${d}d`
  return DAY_MONTH.format(mtime * 1000)
}

const toProjectDirName = (absPath: string) =>
  absPath.replace(/[^a-zA-Z0-9]/g, "-")

export const historyFolder = (cwd: string) =>
  join(CLAUDE_PROJECTS, toProjectDirName(cwd))

const withMeta = (
  session: Session,
  { title, prompt }: TranscriptMeta,
): Session => ({
  ...session,
  unread: undefined,
  label:
    title && prompt && title !== prompt
      ? `${title} — ${prompt}`
      : title || prompt || session.label,
  title,
  prompt,
})

export const withKnownMeta = (session: Session) => {
  const meta = session.unread && knownMeta(session.unread)
  return meta ? withMeta(session, meta) : session
}

// A name chosen here stands alone, without the prompt.
export const named = (session: Session, name: string): Session => ({
  ...session,
  label: name,
  title: name,
  prompt: undefined,
  unread: undefined,
})

const writeState = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2))

const loadTexts = (file: string): Record<string, string> => readJson(file) ?? {}

// An empty text removes the entry.
const saveText = (file: string, key: string, text: string) => {
  const texts = loadTexts(file)
  if (text === (texts[key] ?? "")) return
  if (text) texts[key] = text
  else delete texts[key]
  writeState(file, texts)
}

export const saveSessionLabel = (key: string, label: string) =>
  saveText(SESSION_LABELS_FILE, key, label)

export const removeSessionLabel = (key: string) =>
  saveText(SESSION_LABELS_FILE, key, "")

export const saveSessionTag = (key: string, tag: string) =>
  saveText(SESSION_TAGS_FILE, key, tag)

const loadSessionPins = () => new Set<string>(readJson(SESSION_PINS_FILE))

export const toggleSessionPin = (key: string) => {
  const pins = loadSessionPins()
  if (!pins.delete(key)) pins.add(key)
  writeState(SESSION_PINS_FILE, [...pins])
}

const registeredProjects = (): Record<string, any> | undefined =>
  readJson(CLAUDE_JSON)?.projects

// Windows paths to one folder can differ in case, `d:` and `D:` above all.
const folderKey = (folder: string) =>
  process.platform === "win32" ? folder.toLowerCase() : folder

// Named after where the session ran, maybe above its last cwd, and cut at 200
// characters plus a hash. With no match any cwd will do: resuming goes by id.
const cwdOf = async (folder: string, transcripts: TranscriptFile[]) => {
  const name = basename(folder).slice(0, 200).toLowerCase()
  let start: string | undefined
  for (const { path, size } of transcripts)
    for (const cwd of await readCwds(path, size).catch(() => [])) {
      start ??= cwd
      for (let dir = cwd, below = ""; dir !== below; dir = dirname(dir)) {
        if (toProjectDirName(dir).slice(0, 200).toLowerCase() === name)
          return dir
        below = dir
      }
    }
  return start
}

// The folders on disk are the list. A worktree or the home folder has history
// but no entry in .claude.json, and going by that file alone hides it.
const loadHistory = async () => {
  const known = new Map<string, string>()
  for (const cwd of Object.keys(registeredProjects() ?? {})) {
    const key = folderKey(historyFolder(cwd))
    if (!known.has(key) || existsSync(cwd)) known.set(key, resolve(cwd))
  }
  const names = await readdir(CLAUDE_PROJECTS).catch(() => [])
  return Promise.all(
    names.map(async (name) => {
      const folder = join(CLAUDE_PROJECTS, name)
      const files = await readdir(folder).catch(() => [])
      const transcripts = await Promise.all(
        files
          .filter((file) => file.endsWith(".jsonl"))
          .map(async (file) => {
            const path = join(folder, file)
            const stats = await stat(path).catch(() => undefined)
            return stats
              ? [{ path, mtime: stats.mtimeMs / 1000, size: stats.size }]
              : []
          }),
      ).then((found) => found.flat())
      const cwd =
        known.get(folderKey(folder)) ?? (await cwdOf(folder, transcripts))
      return { folder, cwd, transcripts }
    }),
  )
}

// Lists every session from file names and dates alone, so the rows and their order
// are complete and final at once. Titles and prompts come later, from `unread`.
export const loadSessions = async (): Promise<Session[]> => {
  const sessions: Session[] = []
  for (const { folder, cwd, transcripts } of await loadHistory()) {
    // Unknown when no transcript says.
    if (!cwd) continue
    const isChat = cwd === HOME || isManagedChatDir(cwd)
    for (const transcript of transcripts)
      sessions.push({
        dir: cwd,
        label: isChat ? humanLabel(cwd) : kebabLabel(cwd),
        unread: transcript,
        path: shortPath(cwd),
        type: isChat ? "chat" : "code",
        mtime: transcript.mtime,
        ago: timeAgo(transcript.mtime),
        claudeProjectDir: folder,
        sessionId: basename(transcript.path, ".jsonl"),
        hasClaudeMd: isChat && existsSync(join(cwd, "CLAUDE.md")),
      })
  }

  const opened = new Set(sessions.map((s) => s.dir))
  for (const name of await readdir(CHATS_DIR).catch(() => [])) {
    const dir = join(CHATS_DIR, name)
    const dirStat = await stat(dir).catch(() => undefined)
    if (!dirStat?.isDirectory() || opened.has(dir)) continue
    const mtime = dirStat.mtimeMs / 1000
    sessions.push({
      dir,
      label: humanLabel(dir),
      path: shortPath(dir),
      type: "chat",
      mtime,
      ago: timeAgo(mtime),
      claudeProjectDir: historyFolder(dir),
      hasClaudeMd: existsSync(join(dir, "CLAUDE.md")),
    })
  }

  const labels = loadTexts(SESSION_LABELS_FILE)
  const pins = loadSessionPins()
  const tags = loadTexts(SESSION_TAGS_FILE)
  return sessions
    .map((s) => {
      if (s.type === "chat") {
        s.pinned = pins.has(stateKey(s))
        s.tag = tags[stateKey(s)]
      }
      const label = labels[stateKey(s)]
      if (label) return named(s, label)
      return withKnownMeta(s)
    })
    .sort(
      (a, b) => b.mtime - a.mtime || sessionKey(a).localeCompare(sessionKey(b)),
    )
}

const samePath = (a: unknown, b: string) =>
  typeof a === "string" && relative(a, b) === ""

const sessionsIn = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => basename(name, ".jsonl"))
    : []

// Whether nothing in it is worth keeping: no memory, downloads, backups, or files
// of a session whose transcript is somewhere else.
const isSpent = (folder: string, leftovers: string[] = []) =>
  statSync(folder, { throwIfNoEntry: false })?.isDirectory() &&
  readdirSync(folder, { withFileTypes: true }).every((entry) => {
    const path = join(folder, entry.name)
    return entry.isDirectory()
      ? leftovers.includes(path) || !readdirSync(path).length
      : entry.name.endsWith(".json")
  })

// Kept nowhere else, and a missing folder can be on a drive that is not connected.
const hasSettings = (project: any) =>
  project.allowedTools?.length || Object.keys(project.mcpServers ?? {}).length

const forgetProjects = (isGone: (path: string) => boolean) =>
  editProjects(CLAUDE_JSON, (projects) => {
    for (const path of Object.keys(projects))
      if (isGone(path) && !hasSettings(projects[path])) delete projects[path]
  })

// Only what holds nothing: sessions are deleted from the list, with its guards.
export const findCleanItems = async (): Promise<CleanItem[]> => {
  // Without the list of projects every history would look orphaned.
  const projects = registeredProjects()
  if (!projects) return []
  const registered = Object.keys(projects)
  const items: CleanItem[] = []
  // Different paths can share one history folder (`a-b` and `a/b`). Such a folder
  // is never removed on behalf of one of them.
  const owners = Map.groupBy(registered, (cwd) => folderKey(historyFolder(cwd)))
  const names = await readdir(CLAUDE_PROJECTS).catch(() => [])
  const folders = new Map(
    names
      .map((name) => join(CLAUDE_PROJECTS, name))
      .map((folder) => [folderKey(folder), folder]),
  )
  const leftovers = Map.groupBy(findLeftovers(CONFIG_DIR), (artifact) =>
    dirname(artifact.path),
  )
  const leftIn = (folder: string) =>
    leftovers.get(folder)?.map(({ path }) => path) ?? []

  const add = (reason: string, folder?: string, cwd?: string) => {
    const inside = folder ? leftIn(folder) : []
    if (folder && !isSpent(folder, inside)) return
    items.push({
      id: `${reason}:${cwd ?? folder}`,
      reason,
      label: shortPath(cwd ?? folder!),
      trash: folder ? [...inside, folder] : [],
      forget: cwd,
    })
    if (folder) leftovers.delete(folder)
  }

  for (const cwd of registered) {
    if (hasSettings(projects[cwd])) continue
    const key = folderKey(historyFolder(cwd))
    const folder = folders.get(key)
    const own = owners.get(key)!.length > 1 ? undefined : folder
    if (!existsSync(cwd)) add("ghost (directory deleted)", own, cwd)
    else if (
      !projects[cwd].hasTrustDialogAccepted &&
      (!folder || isSpent(folder, leftIn(folder)))
    )
      add("no history", own, cwd)
  }
  for (const [key, folder] of folders)
    if (!owners.has(key)) add("orphaned history", folder)

  // One row per kind, since a config dir can hold thousands of these.
  const rest = Map.groupBy([...leftovers.values()].flat(), (a) => a.store)
  for (const [store, artifacts] of rest)
    items.push({
      id: `leftovers:${store}`,
      label: `${artifacts.length} × ${store}`,
      reason: "orphaned session artifacts",
      trash: artifacts.map(({ path }) => path),
    })
  return items
}

// Returns how many could not be removed.
export const removeCleanItems = (items: CleanItem[]): number => {
  const paths = items.flatMap((item) => item.trash)
  const left = new Set(trashPaths(paths, CONFIG_DIR))
  const removed = items.filter((i) => !i.trash.some((path) => left.has(path)))
  const forgotten = new Set(removed.map((item) => item.forget))
  forgetProjects((path) => forgotten.has(path))
  return items.length - removed.length
}

// Clears up after sessions that were deleted or moved away. What is on disk
// decides, since a session can have started after the list was read.
const sweepEmptied = (sessions: Session[]) => {
  const emptied = sessions.filter((s) => !sessionsIn(s.claudeProjectDir).length)
  const chats = emptied.filter((s) => isManagedChatDir(s.dir))
  const spent = emptied
    .map((s) => s.claudeProjectDir)
    .filter((folder) => isSpent(folder))
  const left = trashPaths([...new Set([...chats.map((s) => s.dir), ...spent])])
  for (const { dir } of chats) if (!left.includes(dir)) removeSessionLabel(dir)
  // A project that still exists keeps its settings and permissions.
  const gone = emptied.map((s) => s.dir).filter((dir) => !existsSync(dir))
  if (gone.length)
    forgetProjects((path) => gone.some((dir) => samePath(path, dir)))
  return left
}

export const previewDeletion = (id: string) => {
  const artifacts = findArtifacts(CONFIG_DIR).get(id) ?? []
  return {
    ...inspectArtifacts(artifacts),
    files: artifacts.length,
    prompts: countPrompts(CLAUDE_ENV, id),
    isRunning: runningSessions(CONFIG_DIR).has(id),
  }
}

export const deleteSessions = (
  targets: Session[],
  force?: boolean,
): Map<Session, DeleteOutcome> => {
  // Chats whose folder should go too, but cannot. Known before anything is gone.
  const stuck = targets.filter(
    ({ dir, claudeProjectDir }) =>
      isManagedChatDir(dir) &&
      sessionsIn(claudeProjectDir).every((id) =>
        targets.some((s) => s.sessionId === id),
      ) &&
      isTooLong(dir),
  )
  const ids = targets.flatMap((s) => (!stuck.includes(s) && s.sessionId) || [])
  const outcomes = deleteSessionData(ids, CLAUDE_ENV, force)
  const outcomeOf = (s: Session) => {
    if (stuck.includes(s)) return "too long"
    // A chat that was never opened has a folder but no session.
    return s.sessionId ? outcomes.get(s.sessionId)! : "done"
  }
  const left = sweepEmptied(targets.filter((s) => outcomeOf(s) === "done"))
  return new Map(
    targets.map((s) => [s, left.includes(s.dir) ? "failed" : outcomeOf(s)]),
  )
}

export type MoveAnalysis = { lineCount: number; embeddedRefs: number }

const transcriptPath = ({ claudeProjectDir, sessionId }: Session) =>
  join(claudeProjectDir, `${sessionId}.jsonl`)

// Hands the event loop back every so often, so keys keep working on a large
// transcript.
export const analyzeSessionMove = async (
  session: Session,
): Promise<MoveAnalysis> => {
  // As it reads inside JSON, where a Windows path has its backslashes doubled.
  const needle = JSON.stringify(session.dir).slice(1, -1)
  const analysis = { lineCount: 0, embeddedRefs: 0 }
  const content = await readFile(transcriptPath(session)).catch(() =>
    Buffer.alloc(0),
  )
  for (let start = 0, lines = 1; start < content.length; lines++) {
    const newline = content.indexOf("\n", start)
    const end = newline === -1 ? content.length : newline
    const line = content.toString("utf8", start, end)
    start = end + 1
    if (lines % 500 === 0) await nextTurn()
    let refs = line.split(needle).length - 1
    try {
      if (samePath(JSON.parse(line).cwd, session.dir)) {
        analysis.lineCount++
        refs = Math.max(0, refs - 1)
      }
    } catch {}
    analysis.embeddedRefs += refs
  }
  return analysis
}

const registerProject = (dir: string) =>
  editProjects(CLAUDE_JSON, (projects) => {
    if (Object.keys(projects).some((path) => samePath(path, dir))) return
    // Claude Code writes its own entries with forward slashes.
    projects[dir.replaceAll(sep, "/")] = {}
  })

export const moveSession = async (
  session: Session,
  toDir: string,
): Promise<{ ok: boolean; error?: string }> => {
  const fail = (error: string) => ({ ok: false, error })
  const id = session.sessionId!
  if (samePath(toDir, session.dir))
    return fail("destination is the same as the source")
  if (runningSessions(CONFIG_DIR).has(id))
    return fail("session is running, close it first")
  try {
    const srcPath = transcriptPath(session)
    const toFolder = historyFolder(toDir)
    const destPath = join(toFolder, `${id}.jsonl`)
    if (!existsSync(srcPath)) return fail("source session not found")
    if (existsSync(destPath))
      return fail("a session with this id already exists at the destination")
    const { atime, mtime, mtimeMs } = statSync(srcPath)

    const rewritten = readFileSync(srcPath, "utf8")
      .split("\n")
      .map((line) => {
        try {
          const entry = JSON.parse(line)
          return samePath(entry.cwd, session.dir)
            ? JSON.stringify({ ...entry, cwd: toDir })
            : line
        } catch {
          return line
        }
      })
      .join("\n")

    mkdirSync(toDir, { recursive: true })
    mkdirSync(toFolder, { recursive: true })
    // Subagent transcripts and long tool results. The destination can have some
    // already, from when the session ran there.
    const sidecar = join(session.claudeProjectDir, id)
    if (existsSync(sidecar))
      await cp(sidecar, join(toFolder, id), { recursive: true, force: false })
    writeFileSync(destPath, rewritten)
    utimesSync(destPath, atime, mtime)
    const isChanged = statSync(srcPath).mtimeMs !== mtimeMs
    if (isChanged || trashPaths([srcPath], CONFIG_DIR).length) {
      rmSync(destPath)
      return fail(
        isChanged
          ? "the session was written to meanwhile"
          : "the original could not be moved to the trash",
      )
    }
    trashPaths([sidecar], CONFIG_DIR)

    registerProject(toDir)
    sweepEmptied([session])
    return { ok: true }
  } catch (error: any) {
    return fail(error.message)
  }
}
