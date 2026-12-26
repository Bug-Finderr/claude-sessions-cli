import { findCleanItems, removeCleanItems } from "./sessions"

export type CleanItem = {
  id: string
  label: string
  reason: string
  trash: string[]
  // The path whose entry leaves .claude.json.
  forget?: string
}

// One item, or the heading of all that share a reason.
export type CleanRow = { reason: string; ids: string[]; item?: CleanItem }

// Selection is held by id, never by position: what scrolls or moves on screen
// cannot change what gets removed.
export type CleanState = { cursor: number; selected: ReadonlySet<string> }

const idsOf = (items: CleanItem[]) => items.map((item) => item.id)

export const cleanRows = (items: CleanItem[]): CleanRow[] =>
  [...Map.groupBy(items, (item) => item.reason)].flatMap(
    ([reason, members]) => [
      { reason, ids: idsOf(members) },
      ...members.map((item) => ({ reason, ids: [item.id], item })),
    ],
  )

export const initialCleanState = (items: CleanItem[]): CleanState => ({
  cursor: 0,
  selected: new Set(idsOf(items)),
})

export const moveClean = (
  state: CleanState,
  rows: CleanRow[],
  delta: number,
): CleanState => ({
  ...state,
  cursor: Math.max(0, Math.min(rows.length - 1, state.cursor + delta)),
})

export const toggleAll = (selected: ReadonlySet<string>, ids: string[]) => {
  const next = new Set(selected)
  const remove = ids.every((id) => selected.has(id))
  for (const id of ids)
    if (remove) next.delete(id)
    else next.add(id)
  return next
}

export const toggleCleanRow = (
  state: CleanState,
  rows: CleanRow[],
): CleanState => ({
  ...state,
  selected: toggleAll(state.selected, rows[state.cursor]?.ids ?? []),
})

export const toggleAllClean = (
  state: CleanState,
  items: CleanItem[],
): CleanState => ({
  ...state,
  selected: toggleAll(state.selected, idsOf(items)),
})

export const selectedCleanItems = (state: CleanState, items: CleanItem[]) =>
  items.filter((item) => state.selected.has(item.id))

// Time passes between the scan and the confirmation, and a project can come back
// to life meanwhile. Only what was chosen and still qualifies is removed.
export const runClean = async (chosen: CleanItem[]) => {
  const ids = new Set(idsOf(chosen))
  return removeCleanItems(
    (await findCleanItems()).filter((item) => ids.has(item.id)),
  )
}
