import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  utimesSync,
} from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { DatabaseSync } from "node:sqlite"
import {
  deleteSessionData,
  discoverSession,
  findOrphanArtifacts,
  type ClaudeEnv,
} from "./complete-delete"

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

const rm = (p: string) => rmSync(p, { recursive: true, force: true })
const rmAll = (paths: string[]) => {
  for (const p of paths) rm(p)
  return []
}

// Everything a fixture writes gets "now" as mtime, which the deleter treats
// as a running session — backdate the whole tree so tests exercise the
// normal cold-session path unless they explicitly touch a file.
const backdate = (p: string) => {
  const old = new Date(Date.now() - 60 * 60_000)
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const child = join(p, e.name)
    if (e.isDirectory()) backdate(child)
    else utimesSync(child, old, old)
  }
  utimesSync(p, old, old)
}

// Builds a fake ~/.claude with two sessions (A, B) spread across every
// artifact location the deleter knows about, plus orphan leftovers (C).
const makeFixture = (): ClaudeEnv => {
  const root = mkdtempSync(join(tmpdir(), "claude-fixture-"))
  const dir = join(root, ".claude")
  const file = (p: string, content = "{}") => {
    mkdirSync(join(dir, p, ".."), { recursive: true })
    writeFileSync(join(dir, p), content)
  }
  const emptyDir = (p: string) => mkdirSync(join(dir, p), { recursive: true })

  file(`projects/proj1/${A}.jsonl`, `{"sessionId":"${A}"}\n`)
  file(`projects/proj1/${A}/subagents/agent-1.jsonl`)
  file(`projects/proj1/${B}.jsonl`, `{"sessionId":"${B}"}\n`)
  // worktree leftover: sidecar under another project, no .jsonl next to it
  file(`projects/proj2/${A}/workflows/scripts/wf.js`)

  file(`file-history/${A}/0123456789abcdef@v1`, "snapshot")
  file(`tasks/${A}/.lock`)
  emptyDir(`session-env/${A}`)
  file(`image-cache/${A}/1.png`)
  file(`debug/${A}.txt`, "log")
  file(`security/security_warnings_state_${A}.json`)
  file(`security_warnings_state_${A}.json`)
  file(`todos/${A}-agent-${A}.json`)

  // jobs: one owned by A, one owned by B that forked off A
  file(`jobs/aaaaaaaa/state.json`, JSON.stringify({ sessionId: A }))
  file(
    `jobs/bbbbbbbb/state.json`,
    JSON.stringify({ sessionId: B, forkParentSessionId: A }),
  )
  file(`jobs/bbbbbbbb/tmp/parent-transcript.jsonl`, "copy of A")

  // safety net: a top-level dir this code has never heard of
  file(`brand-new-store/${A}.meta`)
  // user-made backup that merely CONTAINS the uuid — must never be touched
  file(`_backups/${A}.jsonl.bak`, "user backup")
  file(`_backups/notes-about-${A}.txt`, "user notes")

  // orphan leftovers for C (no transcript anywhere)
  file(`file-history/${C}/fedcba9876543210@v1`)
  file(`security/security_warnings_state_${C}.json`)

  file(
    "history.jsonl",
    [
      `{"display":"a1","sessionId":"${A}"}`,
      `{"display":"b1","sessionId":"${B}"}`,
      `{"display":"a2","sessionId":"${A}"}`,
    ].join("\n") + "\n",
  )

  const claudeJsonPath = join(root, ".claude.json")
  writeFileSync(
    claudeJsonPath,
    JSON.stringify({
      projects: {
        "D:/proj1": { lastSessionId: A, allowedTools: [] },
        "D:/proj2": {
          lastSessionId: B,
          activeWorktreeSession: { sessionId: A, worktreeName: "wt" },
        },
      },
    }),
  )

  const db = new DatabaseSync(join(dir, "usage.db"))
  db.exec(
    "CREATE TABLE sessions (session_id TEXT PRIMARY KEY, project_name TEXT);" +
      "CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT);" +
      "CREATE TABLE processed_files (path TEXT PRIMARY KEY, mtime REAL);",
  )
  db.prepare("INSERT INTO sessions VALUES (?, ?)").run(A, "proj1")
  db.prepare("INSERT INTO sessions VALUES (?, ?)").run(B, "proj1")
  db.prepare("INSERT INTO turns (session_id) VALUES (?)").run(A)
  db.prepare("INSERT INTO turns (session_id) VALUES (?)").run(A)
  db.prepare("INSERT INTO turns (session_id) VALUES (?)").run(B)
  db.prepare("INSERT INTO processed_files VALUES (?, ?)").run(
    `${dir}\\projects\\proj1\\${A}.jsonl`,
    1,
  )
  db.close()

  backdate(dir)
  return { configDir: dir, claudeJsonPath }
}

test("discoverSession finds the full anatomy", () => {
  const env = makeFixture()
  const disc = discoverSession(A, env)
  const kinds = new Map(disc.artifacts.map((a) => [a.kind, a.path]))

  for (const kind of [
    "transcript",
    "sidecar",
    "checkpoints",
    "tasks",
    "session-env",
    "images",
    "debug log",
    "security state",
    "todos",
    "job",
    "job fork copy",
    "other (brand-new-store)",
  ])
    assert.ok(kinds.has(kind), `missing artifact kind: ${kind}`)

  // both sidecar locations: next to the transcript AND the worktree leftover
  assert.equal(disc.artifacts.filter((a) => a.kind === "sidecar").length, 2)
  // both security file locations
  assert.equal(
    disc.artifacts.filter((a) => a.kind === "security state").length,
    2,
  )
  // user files that merely contain the uuid in their name are NOT artifacts
  assert.ok(!disc.artifacts.some((a) => a.path.includes("_backups")))
  assert.equal(disc.historyLines, 2)
  assert.equal(disc.claudeJsonRefs, 2)
  assert.equal(disc.usageDbRows, 3)
  assert.equal(disc.live, false)
  assert.ok(disc.totalBytes > 0)
  rm(env.configDir)
})

test("deleteSessionData removes A completely and leaves B intact", () => {
  const env = makeFixture()
  const dir = env.configDir
  const res = deleteSessionData(A, env, rmAll)

  assert.equal(res.status, "done")
  assert.equal(res.failed.length, 0)
  assert.equal(res.historyLinesRemoved, 2)
  assert.equal(res.claudeJsonEdited, true)
  assert.equal(res.usageDb, "cleaned")

  // every A artifact is gone
  for (const p of [
    `projects/proj1/${A}.jsonl`,
    `projects/proj1/${A}`,
    `projects/proj2/${A}`,
    `file-history/${A}`,
    `tasks/${A}`,
    `session-env/${A}`,
    `image-cache/${A}`,
    `debug/${A}.txt`,
    `security/security_warnings_state_${A}.json`,
    `security_warnings_state_${A}.json`,
    `todos/${A}-agent-${A}.json`,
    `jobs/aaaaaaaa`,
    `jobs/bbbbbbbb/tmp/parent-transcript.jsonl`,
    `brand-new-store/${A}.meta`,
  ])
    assert.equal(existsSync(join(dir, p)), false, `should be deleted: ${p}`)

  // B untouched — including the fork job that lost only the parent copy
  assert.equal(existsSync(join(dir, `projects/proj1/${B}.jsonl`)), true)
  assert.equal(existsSync(join(dir, "jobs/bbbbbbbb/state.json")), true)
  // the user's own backups survive
  assert.equal(existsSync(join(dir, `_backups/${A}.jsonl.bak`)), true)
  assert.equal(existsSync(join(dir, `_backups/notes-about-${A}.txt`)), true)

  const history = readFileSync(join(dir, "history.jsonl"), "utf8")
  assert.ok(!history.includes(A))
  assert.ok(history.includes(B))

  const claudeJson = JSON.parse(readFileSync(env.claudeJsonPath, "utf8"))
  assert.equal(claudeJson.projects["D:/proj1"].lastSessionId, undefined)
  assert.equal(claudeJson.projects["D:/proj1"].allowedTools.length, 0)
  assert.equal(claudeJson.projects["D:/proj2"].lastSessionId, B)
  assert.equal(claudeJson.projects["D:/proj2"].activeWorktreeSession, undefined)

  const db = new DatabaseSync(join(dir, "usage.db"), { readOnly: true })
  const count = (sql: string, arg: string) =>
    (db.prepare(sql).get(arg) as { n: number }).n
  assert.equal(count("SELECT COUNT(*) n FROM sessions WHERE session_id = ?", A), 0)
  assert.equal(count("SELECT COUNT(*) n FROM turns WHERE session_id = ?", A), 0)
  assert.equal(count("SELECT COUNT(*) n FROM turns WHERE session_id = ?", B), 1)
  assert.equal(count("SELECT COUNT(*) n FROM processed_files WHERE path LIKE ?", `%${A}%`), 0)
  db.close()
  rm(dir)
})

test("a session with a live PID marker is refused", () => {
  const env = makeFixture()
  mkdirSync(join(env.configDir, "sessions"), { recursive: true })
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid: process.pid, sessionId: A }),
  )
  const res = deleteSessionData(A, env, rmAll)
  assert.equal(res.status, "live")
  assert.equal(existsSync(join(env.configDir, `projects/proj1/${A}.jsonl`)), true)
  rm(env.configDir)
})

test("a stale PID marker (dead process) does not block deletion", () => {
  const env = makeFixture()
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid
  mkdirSync(join(env.configDir, "sessions"), { recursive: true })
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid: dead, sessionId: A }),
  )
  assert.equal(discoverSession(A, env).live, false)
  rm(env.configDir)
})

test("recent file activity counts as live even without a marker", () => {
  const env = makeFixture()
  // background/workflow sessions write no PID marker — a fresh transcript
  // mtime is the only signal they're running
  writeFileSync(
    join(env.configDir, `projects/proj1/${A}.jsonl`),
    `{"sessionId":"${A}"}\n`,
  )
  const res = deleteSessionData(A, env, rmAll)
  assert.equal(res.status, "live")
  assert.equal(res.removed.length, 0)
  rm(env.configDir)
})

test("force deletes a recently-active session without a marker", () => {
  const env = makeFixture()
  // the heuristic can't tell "running" from "exited seconds ago" — an
  // explicit force must win
  writeFileSync(
    join(env.configDir, `projects/proj1/${A}.jsonl`),
    `{"sessionId":"${A}"}\n`,
  )
  assert.equal(discoverSession(A, env).liveKind, "recent")
  assert.equal(deleteSessionData(A, env, rmAll).status, "live")
  assert.equal(deleteSessionData(A, env, rmAll, true).status, "done")
  rm(env.configDir)
})

test("force never bypasses a live PID marker", () => {
  const env = makeFixture()
  mkdirSync(join(env.configDir, "sessions"), { recursive: true })
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid: process.pid, sessionId: A }),
  )
  assert.equal(discoverSession(A, env).liveKind, "marker")
  assert.equal(deleteSessionData(A, env, rmAll, true).status, "live")
  assert.equal(
    existsSync(join(env.configDir, `projects/proj1/${A}.jsonl`)),
    true,
  )
  rm(env.configDir)
})

test("shared files stay untouched when artifact deletion fails", () => {
  const env = makeFixture()
  // a remove that deletes nothing (e.g. no trash CLI installed)
  const res = deleteSessionData(A, env, (paths) => [...paths])
  assert.equal(res.status, "failed")
  assert.ok(res.failed.length > 0)
  assert.equal(res.historyLinesRemoved, 0)
  assert.ok(readFileSync(join(env.configDir, "history.jsonl"), "utf8").includes(A))
  const claudeJson = JSON.parse(readFileSync(env.claudeJsonPath, "utf8"))
  assert.equal(claudeJson.projects["D:/proj1"].lastSessionId, A)
  const db = new DatabaseSync(join(env.configDir, "usage.db"), { readOnly: true })
  const n = (db.prepare("SELECT COUNT(*) n FROM sessions WHERE session_id = ?").get(A) as { n: number }).n
  assert.equal(n, 1)
  db.close()
  rm(env.configDir)
})

test("findOrphanArtifacts reports only stale sessions without transcripts", () => {
  const env = makeFixture()
  const orphans = findOrphanArtifacts(env)
  assert.ok(orphans.length >= 2)
  assert.ok(orphans.every((o) => o.sessionId === C))
  const kinds = orphans.map((o) => o.kind).sort()
  assert.deepEqual(kinds, ["checkpoints", "security state"])
  rm(env.configDir)
})

test("recently written artifacts are not classified as orphans", () => {
  const env = makeFixture()
  // simulate a just-started session that hasn't flushed a transcript yet
  const fresh = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
  mkdirSync(join(env.configDir, "file-history", fresh), { recursive: true })
  writeFileSync(join(env.configDir, "file-history", fresh, "x@v1"), "snap")
  assert.ok(findOrphanArtifacts(env).every((o) => o.sessionId !== fresh))
  rm(env.configDir)
})

test("rejects anything that is not a session UUID", () => {
  const env = makeFixture()
  assert.throws(() => discoverSession("../../etc", env))
  assert.throws(() => deleteSessionData("aaaa", env, rmAll))
  rm(env.configDir)
})
