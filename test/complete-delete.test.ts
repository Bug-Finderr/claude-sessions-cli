import { after, test } from "node:test"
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
import {
  countPrompts,
  deleteSessionData,
  findArtifacts,
  findLeftovers,
  type ClaudeEnv,
} from "../src/complete-delete.ts"

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"

const rm = (p: string) => rmSync(p, { recursive: true, force: true })
const rmAll = (paths: string[]) => {
  for (const p of paths) rm(p)
  return []
}

const remove = (env: ClaudeEnv, id: string, force = false) =>
  deleteSessionData([id], env, force, rmAll).get(id)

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
  after(() => rm(root))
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

  backdate(dir)
  return { configDir: dir, claudeJsonPath }
}

test("finds every file of a session, and none that people made", () => {
  const env = makeFixture()
  const stores = findArtifacts(env.configDir)
    .get(A)!
    .map(({ store }) => store)
  assert.deepEqual(stores.sort(), [
    "brand-new-store",
    "debug",
    "file-history",
    "fork",
    "image-cache",
    "jobs",
    "projects", // transcript
    "projects", // sidecar next to it
    "projects", // sidecar a worktree left in another project
    "security",
    "security",
    "session-env",
    "tasks",
    "todos",
  ])
  assert.equal(countPrompts(env, A), 2)
})

test("deleteSessionData removes A completely and leaves B intact", () => {
  const env = makeFixture()
  const dir = env.configDir
  assert.equal(remove(env, A), "done")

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

})

test("a session with a live PID marker is refused, forced or not", () => {
  const env = makeFixture()
  mkdirSync(join(env.configDir, "sessions"), { recursive: true })
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid: process.pid, sessionId: A }),
  )
  assert.equal(remove(env, A), "running")
  assert.equal(remove(env, A, true), "running")
  assert.equal(existsSync(join(env.configDir, `projects/proj1/${A}.jsonl`)), true)
})

test("a stale PID marker (dead process) does not block deletion", () => {
  const env = makeFixture()
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid
  mkdirSync(join(env.configDir, "sessions"), { recursive: true })
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid: dead, sessionId: A }),
  )
  assert.equal(remove(env, A), "done")
})

test("force deletes a recently-active session without a marker", () => {
  const env = makeFixture()
  // the heuristic can't tell "running" from "exited seconds ago" — an
  // explicit force must win
  writeFileSync(
    join(env.configDir, `projects/proj1/${A}.jsonl`),
    `{"sessionId":"${A}"}\n`,
  )
  assert.equal(remove(env, A), "recent")
  assert.ok(existsSync(join(env.configDir, `projects/proj1/${A}.jsonl`)))
  assert.equal(remove(env, A, true), "done")
})

test("shared files stay untouched when artifact deletion fails", () => {
  const env = makeFixture()
  // a remove that deletes nothing (e.g. no trash CLI installed)
  const outcomes = deleteSessionData([A], env, false, (paths) => paths)
  assert.equal(outcomes.get(A), "failed")
  assert.ok(readFileSync(join(env.configDir, "history.jsonl"), "utf8").includes(A))
  const claudeJson = JSON.parse(readFileSync(env.claudeJsonPath, "utf8"))
  assert.equal(claudeJson.projects["D:/proj1"].lastSessionId, A)
})

test("leftovers are only those of old sessions without a transcript", () => {
  const env = makeFixture()
  const leftovers = findLeftovers(env.configDir)
  assert.deepEqual(leftovers.map(({ store }) => store).sort(), [
    "file-history",
    "security",
  ])
  assert.ok(leftovers.every(({ path }) => path.includes(C)))
})

test("recently written artifacts are not leftovers", () => {
  const env = makeFixture()
  // simulate a just-started session that hasn't flushed a transcript yet
  const fresh = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
  mkdirSync(join(env.configDir, "file-history", fresh), { recursive: true })
  writeFileSync(join(env.configDir, "file-history", fresh, "x@v1"), "snap")
  assert.ok(findLeftovers(env.configDir).every((a) => !a.path.includes(fresh)))
})

test("one batch reports each session on its own", () => {
  const env = makeFixture()
  const stuck = join(env.configDir, `projects/proj1/${B}.jsonl`)
  const outcomes = deleteSessionData([A, B], env, false, (paths) => {
    rmAll(paths.filter((p) => p !== stuck))
    return [stuck]
  })
  assert.deepEqual([...outcomes], [
    [A, "done"],
    [B, "failed"],
  ])
  assert.equal(countPrompts(env, A), 0)
  assert.equal(countPrompts(env, B), 1)
})
