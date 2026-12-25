import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cleanRows,
  initialCleanState,
  moveClean,
  runClean,
  selectedCleanItems,
  toggleAllClean,
  toggleCleanRow,
} from "../src/clean.ts"

const item = (id, reason) => ({ id, label: id, reason, trash: [] })
const ids = (items) => items.map(({ id }) => id)

test("toggles the row under the cursor: one entry, or a whole group", () => {
  const items = [item("a", "ghost"), item("b", "orphan"), item("c", "ghost")]
  const rows = cleanRows(items)
  const start = initialCleanState(items)
  const onC = moveClean(start, rows, 2)
  assert.equal(rows[onC.cursor].item.id, "c")

  const withoutC = toggleCleanRow(onC, rows)
  assert.deepEqual(ids(selectedCleanItems(withoutC, items)), ["a", "b"])

  const onGroup = moveClean(withoutC, rows, -2)
  const full = toggleCleanRow(onGroup, rows)
  assert.deepEqual(ids(selectedCleanItems(full, items)), ["a", "b", "c"])
  const orphanOnly = toggleCleanRow(full, rows)
  assert.deepEqual(ids(selectedCleanItems(orphanOnly, items)), ["b"])

  const all = toggleAllClean(orphanOnly, items)
  assert.equal(all.selected.size, 3)
  assert.equal(toggleAllClean(all, items).selected.size, 0)
})

test("the cursor stays within the rows", () => {
  const items = [item("a", "ghost")]
  const rows = cleanRows(items)
  const state = initialCleanState(items)
  assert.equal(moveClean(state, rows, -5).cursor, 0)
  assert.equal(moveClean(state, rows, 5).cursor, 1)
})

test("removes only what was chosen and still qualifies", async () => {
  const [chosen, revived, other] = ["a", "b", "c"].map((id) => item(id, "ghost"))
  let removed
  const failed = await runClean(
    [chosen, revived],
    async () => [other, chosen],
    (items) => {
      removed = ids(items)
      return 1
    },
  )
  assert.deepEqual(removed, ["a"])
  assert.equal(failed, 1)
})
