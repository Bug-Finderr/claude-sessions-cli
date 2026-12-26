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
  paths.forEach(rm)
  return []
}

const remove = (env: ClaudeEnv, id: string, force = false) =>
  deleteSessionData([id], env, force, rmAll).get(id)

// The deleter treats anything just written as a session in use.
const backdate = (p: string) => {
  const old = new Date(Date.now() - 60 * 60_000)
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const child = join(p, e.name)
    if (e.isDirectory()) backdate(child)
    else utimesSync(child, old, old)
  }
  utimesSync(p, old, old)
}

// A fake ~/.claude with sessions A and B in every place the deleter knows, and
// leftovers of C.
const makeFixture = (): ClaudeEnv => {
  const root = mkdtempSync(join(tmpdir(), "claude-fixture-"))
  after(() => rm(root))
  const dir = join(root, ".claude")
  const file = (p: string, content = "{}") => {
    mkdirSync(join(dir, p, ".."), { recursive: true })
    writeFileSync(join(dir, p), content)
  }

  file(`projects/proj1/${A}.jsonl`, `{"sessionId":"${A}"}\n`)
  file(`projects/proj1/${A}/subagents/agent-1.jsonl`)
  file(`projects/proj1/${B}.jsonl`, `{"sessionId":"${B}"}\n`)
  // left by a worktree: no .jsonl next to it
  file(`projects/proj2/${A}/workflows/scripts/wf.js`)

  file(`file-history/${A}/0123456789abcdef@v1`, "snapshot")
  file(`tasks/${A}/.lock`)
  mkdirSync(join(dir, `session-env/${A}`), { recursive: true })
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
  // began as A, and goes on as B since a /clear
  file(
    `jobs/dddddddd/state.json`,
    JSON.stringify({ sessionId: A, resumeSessionId: B }),
  )
  file(`usage-data/session-meta/${A}.json`)

  // a store the deleter has never heard of
  file(`brand-new-store/${A}.meta`)
  // made by the user, with the id in the name
  file(`_backups/${A}.jsonl.bak`, "user backup")
  file(`_backups/notes-about-${A}.txt`, "user notes")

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
    join("usage-data", "session-meta"),
  ])
  assert.equal(countPrompts(env, A), 2)
})

test("deleteSessionData removes A completely and leaves B intact", () => {
  const env = makeFixture()
  const dir = env.configDir
  assert.equal(remove(env, A), "done")

  assert.ok(!findArtifacts(dir).has(A))
  for (const kept of [
    `projects/proj1/${B}.jsonl`,
    "jobs/bbbbbbbb/state.json",
    "jobs/dddddddd/state.json",
    `_backups/${A}.jsonl.bak`,
    `_backups/notes-about-${A}.txt`,
  ])
    assert.ok(existsSync(join(dir, kept)), kept)

  assert.equal(countPrompts(env, A), 0)
  assert.equal(countPrompts(env, B), 1)
  assert.deepEqual(JSON.parse(readFileSync(env.claudeJsonPath, "utf8")), {
    projects: {
      "D:/proj1": { allowedTools: [] },
      "D:/proj2": { lastSessionId: B },
    },
  })
})

// The marker Claude Code leaves while a session runs.
const mark = (env: ClaudeEnv, pid: number) => {
  mkdirSync(join(env.configDir, "sessions"))
  writeFileSync(
    join(env.configDir, "sessions", "123.json"),
    JSON.stringify({ pid, sessionId: A }),
  )
}

test("a session with a live PID marker is refused, forced or not", () => {
  const env = makeFixture()
  mark(env, process.pid)
  assert.equal(remove(env, A), "running")
  assert.equal(remove(env, A, true), "running")
  assert.ok(findArtifacts(env.configDir).has(A))
})

test("a stale PID marker (dead process) does not block deletion", () => {
  const env = makeFixture()
  mark(env, spawnSync(process.execPath, ["-e", "0"]).pid)
  assert.equal(remove(env, A), "done")
})

test("force deletes a recently-active session without a marker", () => {
  const env = makeFixture()
  const transcript = join(env.configDir, `projects/proj1/${A}.jsonl`)
  writeFileSync(transcript, "{}")
  assert.equal(remove(env, A), "recent")
  assert.ok(existsSync(transcript))
  assert.equal(remove(env, A, true), "done")
})

test("shared files stay untouched when artifact deletion fails", () => {
  const env = makeFixture()
  // as when no trash command is installed
  const outcomes = deleteSessionData([A], env, false, (paths) => paths)
  assert.equal(outcomes.get(A), "failed")
  assert.equal(countPrompts(env, A), 2)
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
  // a session that has only just started has no transcript yet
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
  assert.deepEqual(Object.fromEntries(outcomes), { [A]: "done", [B]: "failed" })
  assert.equal(countPrompts(env, A), 0)
  assert.equal(countPrompts(env, B), 1)
})

test("prompt history goes with the transcript, even when another file stays", () => {
  const env = makeFixture()
  const stuck = join(env.configDir, `debug/${A}.txt`)
  const outcomes = deleteSessionData([A], env, false, (paths) => {
    rmAll(paths.filter((p) => p !== stuck))
    return [stuck]
  })
  assert.equal(outcomes.get(A), "failed")
  assert.equal(countPrompts(env, A), 0)
})
