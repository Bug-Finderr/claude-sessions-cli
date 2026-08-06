import { test } from "node:test"
import assert from "node:assert/strict"
import { join } from "path"
import {
  CHATS_DIR,
  HOME,
  canonicalProjects,
  fullySweptDirs,
  isManagedChatDir,
  type Session,
} from "./sessions"

const mk = (
  dir: string,
  sessionId: string,
  type: "chat" | "code" = "code",
): Session => ({
  dir,
  label: sessionId,
  path: dir,
  type,
  mtime: 0,
  ago: "",
  claudeProjectDir: `${dir}-projects`,
  sessionId,
})

const a1 = mk("/p/a", "a1")
const a2 = mk("/p/a", "a2")
const b1 = mk("/p/b", "b1")
const chat = mk("/p/chats/x", "c1", "chat")

test("sweeps a dir only when the batch removed its last session", () => {
  assert.deepEqual(fullySweptDirs([a1, a2], [a1, a2, b1]), ["/p/a"])
})

test("a surviving session blocks the sweep of its dir", () => {
  assert.deepEqual(fullySweptDirs([a1], [a1, a2, b1]), [])
})

test("a kept (refused) session blocks the sweep even mid-batch", () => {
  // a2 was targeted but refused → it is not in deleted and still in all
  assert.deepEqual(fullySweptDirs([a1, b1], [a1, a2, b1]), ["/p/b"])
})

test("chat sessions never trigger a project-dir sweep", () => {
  assert.deepEqual(fullySweptDirs([chat], [chat]), [])
})

test("multi-dir batches sweep each emptied dir once", () => {
  assert.deepEqual(fullySweptDirs([a1, a2, b1], [a1, a2, b1]).sort(), [
    "/p/a",
    "/p/b",
  ])
})

test("sweep decision compares by value, not object identity", () => {
  // `all` holding fresh copies (list reloaded mid-dialog) must not read
  // as "other sessions still in the dir"
  const copies = [{ ...a1 }, { ...a2 }, { ...b1 }]
  assert.deepEqual(fullySweptDirs([a1, a2], copies), ["/p/a"])
})

test("spelling variants of one project collapse to the richest entry", () => {
  // separator variants collide on every platform: / and \ both map to "-"
  // in the projects/ dir name
  const projects = {
    "D:/Files/Dev/aistudio": { lastSessionId: "x", allowedTools: [], a: 1 },
    "D:\\Files\\Dev\\aistudio": { hasTrustDialogAccepted: true },
    "D:/Files/Dev/other": {},
  }
  const { keep, drop } = canonicalProjects(projects)
  assert.deepEqual(keep.sort(), ["D:/Files/Dev/aistudio", "D:/Files/Dev/other"])
  assert.deepEqual(drop, ["D:\\Files\\Dev\\aistudio"])
})

test("non-colliding projects are all kept", () => {
  const projects = { "/p/a": {}, "/p/b": {}, "/p/a-sub": {} }
  const { keep, drop } = canonicalProjects(projects)
  assert.equal(keep.length, 3)
  assert.deepEqual(drop, [])
})

test("only dirs under CHATS_DIR count as managed chat folders", () => {
  assert.equal(isManagedChatDir(join(CHATS_DIR, "some-uuid")), true)
  // a session run from the home directory is typed "chat" but its dir
  // must never be trashed as a chat folder
  assert.equal(isManagedChatDir(HOME), false)
  assert.equal(isManagedChatDir(CHATS_DIR), false)
  assert.equal(isManagedChatDir(`${CHATS_DIR}-evil`), false)
})
