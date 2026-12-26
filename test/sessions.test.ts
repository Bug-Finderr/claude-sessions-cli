import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "fs"
import { after, test } from "node:test"
import { tmpdir } from "os"
import { join, resolve } from "path"

const home = realpathSync(mkdtempSync(join(tmpdir(), "sessions-")))
process.env.HOME = process.env.USERPROFILE = home
delete process.env.CLAUDE_CONFIG_DIR
after(() => rmSync(home, { recursive: true, force: true }))

const { CHATS_DIR, HOME, findCleanItems, historyFolder, isManagedChatDir, loadSessions } =
  await import("../src/sessions.ts")

const dir = (...parts: string[]) => {
  const path = join(home, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}
const ran = (folder: string, id: string, ...cwds: string[]) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(
    join(folder, `${id}.jsonl`),
    cwds.map((cwd) => `${JSON.stringify({ cwd })}\n`).join(""),
  )
}

const repo = dir("work", "repo")
const worktree = dir("work", "repo", ".claude", "worktrees", "fix")
const removed = join(home, "work", "removed")
ran(historyFolder(repo), "main", repo)
// Entered from the main checkout, left in a subfolder.
ran(historyFolder(worktree), "worktree", repo, join(worktree, "src"))
ran(historyFolder(removed), "removed", removed)
ran(`${historyFolder(repo)}-renamed`, "renamed", repo)
ran(historyFolder(home), "home", home)
const idle = dir("work", "idle")
mkdirSync(join(historyFolder(idle), "memory"), { recursive: true })
writeFileSync(join(historyFolder(idle), "memory", "MEMORY.md"), "keep")
mkdirSync(historyFolder(join(home, "nothing")), { recursive: true })
// Claude Code writes Windows paths with forward slashes here.
writeFileSync(
  join(home, ".claude.json"),
  JSON.stringify({
    projects: {
      [repo.replaceAll("\\", "/")]: {},
      [idle.replaceAll("\\", "/")]: {},
      // As when its drive is not connected.
      [join(home, "unplugged")]: { mcpServers: { db: {} } },
    },
  }),
)

test("lists every session on disk, registered in .claude.json or not", async () => {
  const sessions = await loadSessions()
  assert.deepEqual(
    Object.fromEntries(sessions.map((s) => [s.sessionId, [s.dir, s.type]])),
    {
      main: [repo, "code"],
      worktree: [worktree, "code"],
      removed: [removed, "code"],
      renamed: [repo, "code"],
      home: [home, "chat"],
    },
  )
})

test("clean-up offers nothing that holds sessions, memory or settings", async () => {
  const items = await findCleanItems()
  assert.deepEqual(
    items.map(({ reason, trash }) => [reason, trash]),
    [["orphaned history", [historyFolder(join(home, "nothing"))]]],
  )
})

test("only dirs under CHATS_DIR count as managed chat folders", () => {
  assert.equal(isManagedChatDir(join(CHATS_DIR, "some-uuid")), true)
  // a session run from the home directory is a chat, but its dir must never be
  // trashed as a chat folder
  assert.equal(isManagedChatDir(HOME), false)
  assert.equal(isManagedChatDir(CHATS_DIR), false)
  assert.equal(isManagedChatDir(`${CHATS_DIR}/../../work`), false)
  assert.equal(isManagedChatDir(resolve(`${CHATS_DIR}-evil`)), false)
})
