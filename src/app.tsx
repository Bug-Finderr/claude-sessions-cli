import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react"
import { render, Box, Text, useInput, useApp, useWindowSize } from "ink"
import { FilterBar, useAppKeys, useFilterMode } from "@kud/ink-ui"
import TextInput from "ink-text-input"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "fs"
import { dirname, join, resolve } from "path"
import { spawnSync } from "child_process"
import { randomUUID } from "crypto"
import { setTimeout as sleep } from "timers/promises"
import {
  cleanRows,
  initialCleanState,
  moveClean,
  runClean,
  selectedCleanItems,
  toggleAll,
  toggleAllClean,
  toggleCleanRow,
} from "./clean"
import type { CleanItem, CleanState } from "./clean"
import { formatBytes, trashPaths } from "./complete-delete"
import { fitHints, HINT_GAP } from "./hints"
import type { HintPair } from "./hints"
import {
  CHATS_DIR,
  CLAUDE_JSON,
  HOME,
  analyzeSessionMove,
  deleteSessions,
  findCleanItems,
  historyFolder,
  isManagedChatDir,
  kebabLabel,
  loadSessions,
  moveSession,
  named,
  previewDeletion,
  removeCleanItems,
  removeSessionLabel,
  saveSessionLabel,
  saveSessionTag,
  sessionKey,
  shortPath,
  stateKey,
  toggleSessionPin,
  withMeta,
} from "./sessions"
import type { MoveAnalysis, Session } from "./sessions"
import { knownMeta, readMetas, readPromptFrom } from "./transcripts"

const unknownFlag = process.argv.slice(2).find((arg) => arg.startsWith("-"))
if (unknownFlag) {
  console.error(`Unknown option: ${unknownFlag}`)
  process.exit(1)
}

const ICON_CHAT = "󰭹"
const ICON_CODE = ""

const SEL_COLOR = "#FF8C00"
// Rows taken around each list, plus one spare: a frame as tall as the terminal
// makes Ink clear the whole screen on every update.
const HEADER_ROWS = 8
const CLEAN_CHROME_ROWS = 7
const FILL_INTERVAL = 80
const FOLDER_OPENER =
  process.platform === "win32"
    ? "explorer"
    : process.platform === "darwin"
      ? "open"
      : "xdg-open"
const TABS = [
  { id: "code", label: "Code", icon: ICON_CODE },
  { id: "chat", label: "Chat", icon: ICON_CHAT },
] as const

type Tab = (typeof TABS)[number]["id"]
type CodeFilter = "all" | "named"

type DisplayItem =
  | { kind: "new" }
  | { kind: "session"; session: Session }
  // A project on the Code tab, a tag on the Chat tab.
  | {
      kind: "group"
      id: string
      label: string
      sessions: Session[]
      isOpen: boolean
    }

let pendingAction: { dir: string; sessionId?: string; name?: string } | null =
  null
let savedTab: Tab = "code"

const windowed = <T,>(
  arr: T[],
  cursor: number,
  height: number,
): { start: number; items: T[] } => {
  const start = Math.max(
    0,
    Math.min(cursor - Math.floor(height / 2), Math.max(0, arr.length - height)),
  )
  return { start, items: arr.slice(start, start + height) }
}

const itemKey = (item?: DisplayItem) =>
  item?.kind === "session"
    ? sessionKey(item.session)
    : item?.kind === "group"
      ? item.id
      : item?.kind

const buildDisplayItems = (
  tab: Tab,
  sessions: Session[],
  search: string,
  open: ReadonlySet<string>,
  codeFilter: CodeFilter,
): DisplayItem[] => {
  const term = search.toLowerCase()
  const matches = sessions.filter(
    (s) =>
      s.type === tab &&
      (s.label.toLowerCase().includes(term) ||
        s.path.toLowerCase().includes(term)) &&
      (codeFilter === "all" || s.title),
  )
  const rows = (members: Session[]) =>
    members.map((session): DisplayItem => ({ kind: "session", session }))
  const groups = (
    members: Session[],
    idOf: (s: Session) => string,
    label: (id: string) => string,
  ) =>
    [...Map.groupBy(members, idOf)].flatMap(([id, group]): DisplayItem[] => [
      {
        kind: "group",
        id,
        label: label(id),
        sessions: group,
        isOpen: open.has(id),
      },
      ...(open.has(id) ? rows(group) : []),
    ])

  if (tab === "code") return groups(matches, (s) => s.dir, kebabLabel)
  const loose = matches.filter((s) => !s.pinned)
  return [
    { kind: "new" },
    ...rows(matches.filter((s) => s.pinned)),
    ...groups(
      loose.filter((s) => s.tag),
      (s) => s.tag!,
      (tag) => tag,
    ),
    ...rows(loose.filter((s) => !s.tag)),
  ]
}

const contextHints = (
  item: DisplayItem | undefined,
  tab: Tab,
  selectedCount: number,
): HintPair[] => {
  const pairs: HintPair[] = [
    ["↑↓", "nav"],
    ["←→", "tab"],
  ]
  if (item?.kind === "new") pairs.push(["enter", "new chat"])
  if (item?.kind === "session" || (item && tab === "code"))
    pairs.push(["enter", "open"])
  if (item?.kind === "group")
    pairs.push(["space", item.isOpen ? "collapse" : "expand"])
  if (item?.kind === "session") pairs.push(["space", "select"], ["a", "all"])
  // A selection takes over `d`, whatever row the cursor is on.
  if (selectedCount)
    pairs.push(["d", `delete ${selectedCount}`], ["esc", "clear"])
  else if (item?.kind === "session") pairs.push(["d", "delete"])
  else if (item && tab === "code") pairs.push(["d", "delete all"])
  if (item?.kind !== "session") return pairs

  const { type, pinned, hasClaudeMd } = item.session
  pairs.push(["r", "rename"])
  if (type === "code") pairs.push(["M", "move"])
  else pairs.push(["p", pinned ? "unpin" : "pin"], ["t", "tag"])
  if (hasClaudeMd) pairs.push(["m", "md"])
  return pairs
}

// Every view indents its content by two cells on each side.
const CONTENT_PADDING = 4

const Hint = ({ pairs }: { pairs: HintPair[] }) => {
  const { columns } = useWindowSize()
  return (
    <Box gap={HINT_GAP}>
      {fitHints([...new Map(pairs)], columns - CONTENT_PADDING).map(([key, desc]) => (
        <Box key={key} gap={1}>
          <Text color="white">{key}</Text>
          <Text dimColor>{desc}</Text>
        </Box>
      ))}
    </Box>
  )
}

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`

const labelOf = (session: Session) =>
  session.unread ? "reading…" : session.label

const CONFIRM: HintPair[] = [
  ["y", "confirm"],
  ["n / esc", "cancel"],
]

// One line of text to type.
const Prompt = ({
  title,
  detail,
  hint = "enter to save · esc to cancel",
  initial = "",
  onSubmit,
  onCancel,
}: {
  title: string
  detail?: string
  hint?: string
  initial?: string
  onSubmit: (value: string) => void
  onCancel: () => void
}) => {
  const [value, setValue] = useState(initial)
  useInput((_, key) => {
    if (key.escape) onCancel()
  })
  return (
    <Box flexDirection="column" paddingX={2}>
      <Text bold>{title}</Text>
      {detail && <Text dimColor>{detail}</Text>}
      <Box marginTop={1} gap={1}>
        <Text color="cyan">›</Text>
        <TextInput
          value={value}
          onChange={setValue}
          onSubmit={(text) => onSubmit(text.trim())}
        />
      </Box>
      <Box marginTop={1}>
        <Text dimColor>{hint}</Text>
      </Box>
    </Box>
  )
}

const REASON_COLOR: Record<string, string> = {
  "ghost (directory deleted)": "red",
  "no history": "yellow",
  "orphaned history": "magenta",
}

const CleanList = ({
  items,
  height,
  onConfirm,
  onCancel,
}: {
  items: CleanItem[]
  height: number
  onConfirm: (selected: CleanItem[]) => void
  onCancel: () => void
}) => {
  const rows = useMemo(() => cleanRows(items), [items])
  const [state, setState] = useState(() => initialCleanState(items))
  // Keys can arrive faster than renders; each one must see the last one's effect.
  const latest = useRef(state)
  const update = (next: CleanState) => {
    latest.current = next
    setState(next)
  }

  useInput((input, key) => {
    if (key.upArrow) update(moveClean(latest.current, rows, -1))
    if (key.downArrow) update(moveClean(latest.current, rows, 1))
    if (input === " ") update(toggleCleanRow(latest.current, rows))
    if (input === "a") update(toggleAllClean(latest.current, items))
    if (input === "y") onConfirm(selectedCleanItems(latest.current, items))
    if (input === "n" || key.escape) onCancel()
  })

  if (!items.length)
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text color="green"> nothing to clean</Text>
        <Box marginTop={1}>
          <Hint pairs={[["esc", "back"]]} />
        </Box>
      </Box>
    )

  const { start, items: visible } = windowed(rows, state.cursor, height)
  const selectedCount = selectedCleanItems(state, items).length

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Box gap={2}>
        <Text bold>Clean up</Text>
        <Text>
          {selectedCount} of {items.length} selected
        </Text>
        {rows.length > visible.length && (
          <Text dimColor>
            rows {start + 1}–{start + visible.length} of {rows.length}
          </Text>
        )}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {visible.map((row, vi) => {
          const sel = start + vi === state.cursor
          const isGroup = row.kind === "group"
          const ids = isGroup ? row.ids : [row.item.id]
          const reason = isGroup ? row.reason : row.item.reason
          const checked = ids.filter((id) => state.selected.has(id)).length
          const mark =
            checked === 0 ? "[ ]" : checked === ids.length ? "[x]" : "[-]"
          const color = checked ? (REASON_COLOR[reason] ?? "white") : "gray"
          return (
            <Box key={isGroup ? `group:${reason}` : row.item.id} gap={1}>
              <Text color={sel ? "cyan" : "gray"}>{sel ? "›" : " "}</Text>
              <Box flexShrink={0} paddingLeft={isGroup ? 0 : 2}>
                <Text color={color}>{mark}</Text>
              </Box>
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                <Text
                  color={isGroup ? color : sel ? "cyan" : undefined}
                  bold={isGroup}
                  dimColor={!isGroup && !sel && !checked}
                  wrap="truncate-middle"
                >
                  {isGroup
                    ? `${reason} · ${checked}/${ids.length}`
                    : row.item.label}
                </Text>
              </Box>
            </Box>
          )
        })}
      </Box>
      <Box marginTop={1}>
        <Hint
          pairs={[
            ["↑↓", "nav"],
            ["space", "toggle"],
            ["a", "all"],
            ["y", `clean ${selectedCount}`],
            ["n / esc", "cancel"],
          ]}
        />
      </Box>
    </Box>
  )
}

// The scan is all or nothing: until it has finished there is no list to confirm.
const CleanConfirm = ({
  items,
  ...rest
}: {
  items: CleanItem[] | null
  height: number
  onConfirm: (selected: CleanItem[]) => void
  onCancel: () => void
}) =>
  items ? (
    <CleanList items={items} {...rest} />
  ) : (
    <Text dimColor> scanning…</Text>
  )

const failedNotice = (failed: number) =>
  `${count(failed, "entry", "entries")} could not be removed`

const CleanApp = () => {
  const { exit } = useApp()
  const { rows } = useWindowSize()
  const [items, setItems] = useState<CleanItem[] | null>(null)
  const [failed, setFailed] = useState<number | null>(null)

  useEffect(() => {
    findCleanItems().then(setItems)
  }, [])

  if (failed !== null)
    return failed ? (
      <Text color="red"> {failedNotice(failed)}</Text>
    ) : (
      <Text color="green"> done</Text>
    )

  return (
    <CleanConfirm
      items={items}
      height={Math.max(1, rows - CLEAN_CHROME_ROWS)}
      onConfirm={async (selected) => {
        setItems(null)
        setFailed(await runClean(selected, findCleanItems, removeCleanItems))
        setTimeout(exit, 300)
      }}
      onCancel={exit}
    />
  )
}

const App = () => {
  const { exit } = useApp()
  const { columns, rows } = useWindowSize()
  const [sessions, setSessions] = useState<Session[] | null>(null)
  // The row a layer (rename, tag, move) was opened on. Pinned, so rows that
  // arrive or move underneath never redirect the action to another session.
  const [opened, setOpened] = useState<Session>()
  const [notice, setNotice] = useState("")
  const [tab, setTab] = useState(savedTab)
  const [mode, setMode] = useState<
    | "list"
    | "new"
    | "rename"
    | "tag"
    | "confirm-delete"
    | "working"
    | "clean-confirm"
    | "preview-claude-md"
    | "move-dest"
    | "move-dest-input"
    | "move-confirm"
  >("list")
  const [cleanItems, setCleanItems] = useState<CleanItem[] | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(
    new Set(),
  )
  // Pinned as well. `project` is set when all of one goes.
  const [doomed, setDoomed] = useState<{
    keys: ReadonlySet<string>
    project?: string
    notice?: string
    // Set once the screen has warned that a session was active moments ago.
    force?: boolean
  } | null>(null)
  const [previewContent, setPreviewContent] = useState<string[]>([])
  const [previewScroll, setPreviewScroll] = useState(0)
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set())
  const [scrollOffset, setScrollOffset] = useState(0)
  const [codeFilter, setCodeFilter] = useState<CodeFilter>("all")
  const [wizCursor, setWizCursor] = useState(0)
  const [moveToDir, setMoveToDir] = useState("")
  const [browseDir, setBrowseDir] = useState(HOME)
  const [moveAnalysis, setMoveAnalysis] = useState<MoveAnalysis | null>(null)
  const analysisCount = useRef(0)

  const unreadCount = sessions?.filter((s) => s.unread).length ?? 0

  // One row to spare: Ink also clears when a frame stops filling the terminal.
  const CHROME_ROWS = 11
  // "New chat" is followed by a blank row.
  const listHeight = Math.max(1, rows - CHROME_ROWS - (tab === "chat" ? 1 : 0))

  const isListActive = mode === "list" && !!sessions
  // Several keys can arrive before the next render, so the cursor is also in a
  // ref, and a key that acts on a row is ignored while the rows are changing.
  const [cursor, setCursorState] = useState(0)
  const liveCursor = useRef(0)
  const listChanging = useRef(false)
  useLayoutEffect(() => {
    listChanging.current = false
  })
  const setCursor = (next: number | ((current: number) => number)) => {
    liveCursor.current =
      typeof next === "function" ? next(liveCursor.current) : next
    setCursorState(liveCursor.current)
  }

  const toTop = () => {
    setCursor(0)
    setScrollOffset(0)
  }

  const filter = useFilterMode({
    isActive: isListActive,
    onChange: toTop,
  })
  const search = filter.term ?? ""

  const build = (from: Session[]) =>
    buildDisplayItems(tab, from, search, openGroups, codeFilter)
  const displayItems = useMemo(
    () => (sessions ? build(sessions) : []),
    [sessions, tab, search, openGroups, codeFilter],
  )

  // ↑↓ always walk the list; j/k only when they are not letters in the term.
  useInput(
    (input, key) => {
      const last = Math.max(0, displayItems.length - 1)
      if (key.upArrow || (input === "k" && !filter.typing))
        setCursor((c) => Math.max(0, c - 1))
      if (key.downArrow || (input === "j" && !filter.typing))
        setCursor((c) => Math.min(last, c + 1))
    },
    { isActive: isListActive },
  )
  const itemUnderCursor = () =>
    listChanging.current ? undefined : displayItems[liveCursor.current]

  const view = useRef({ displayItems, cursor, build })
  view.current = { displayItems, cursor, build }

  const sessionsRef = useRef<Session[] | null>(null)
  const updateSessions = (change: (current: Session[]) => Session[]) => {
    sessionsRef.current = change(sessionsRef.current ?? [])
    setSessions(sessionsRef.current)
  }

  // New titles can add rows above the cursor. The cursor and the scroll follow
  // their row, except at the very top, where new rows should come into view.
  const updateSessionsInPlace = (change: (current: Session[]) => Session[]) => {
    const { displayItems: before, cursor: from, build } = view.current
    updateSessions(change)
    const key = itemKey(before[from])
    const after = build(sessionsRef.current!)
    const to = after.findIndex((i) => itemKey(i) === key)
    if (to === from) return
    if (to === -1)
      return setCursor((c) => Math.max(0, Math.min(after.length - 1, c)))
    setCursor((c) => Math.max(0, c + to - from))
    const lastOffset = Math.max(0, after.length - listHeight)
    setScrollOffset((o) =>
      o === 0 ? 0 : Math.max(0, Math.min(lastOffset, o + to - from)),
    )
  }

  // Every session in a chat folder shares its name, pin and tag.
  const updateLike = (session: Session, change: (s: Session) => Session) =>
    updateSessionsInPlace((current) =>
      current.map((s) => (stateKey(s) === stateKey(session) ? change(s) : s)),
    )

  const loadCount = useRef(0)
  const fillTimer = useRef<NodeJS.Timeout>(undefined)

  const fill = () => {
    fillTimer.current = undefined
    updateSessionsInPlace((current) =>
      current.map((s) => {
        const meta = s.unread && knownMeta(s.unread)
        return meta ? withMeta(s, meta) : s
      }),
    )
  }

  const reload = async () => {
    const load = ++loadCount.current
    const isStale = () => load !== loadCount.current
    const loaded = await loadSessions()
    if (isStale()) return
    updateSessionsInPlace(() => loaded)
    await readMetas(
      loaded.flatMap((s) => s.unread ?? []),
      () => (fillTimer.current ??= setTimeout(fill, FILL_INTERVAL)),
      isStale,
    )
  }

  useEffect(() => {
    void reload()
    return () => {
      loadCount.current++
      clearTimeout(fillTimer.current)
    }
  }, [])

  const target =
    sessions?.find((s) => opened && sessionKey(s) === sessionKey(opened)) ??
    opened
  const openOn = (session: Session, next: "rename" | "tag" | "move-dest") => {
    setOpened(session)
    setMode(next)
  }

  const withKeys = (keys?: ReadonlySet<string>) =>
    keys?.size
      ? (sessions?.filter((s) => keys.has(sessionKey(s))) ?? [])
      : []
  const selected = withKeys(selectedKeys)
  const doomedSessions = withKeys(doomed?.keys)
  const onlyDoomed =
    doomedSessions.length === 1 && !doomed?.project ? doomedSessions[0] : null
  const doomedId = onlyDoomed?.sessionId
  const preview = useMemo(
    () => (doomedId ? previewDeletion(doomedId) : null),
    [doomedId, doomed],
  )

  const confirmDelete = (targets: Session[], project?: string) => {
    setDoomed({ keys: new Set(targets.map(sessionKey)), project })
    setMode("confirm-delete")
  }

  const destBrowseFolders = useMemo(() => {
    try {
      return readdirSync(browseDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => join(browseDir, e.name))
        .sort((a, b) => a.localeCompare(b))
    } catch {
      return []
    }
  }, [browseDir])

  // Keeps the cursor in view, and no empty rows below a list that got shorter.
  useEffect(() => {
    const last = Math.max(0, displayItems.length - listHeight)
    setScrollOffset((offset) =>
      Math.min(cursor, Math.max(cursor - listHeight + 1, Math.min(last, offset))),
    )
  }, [cursor, listHeight, displayItems.length])

  // One project is open at a time, so opening one closes the rows of another.
  const toggleGroup = (id: string) => {
    listChanging.current = true
    const others = tab === "chat" ? [...openGroups].filter((g) => g !== id) : []
    setOpenGroups(new Set(openGroups.has(id) ? others : [...others, id]))
    if (tab === "code")
      setCursor(
        (c) =>
          c -
          displayItems.slice(0, c).filter((i) => i.kind === "session").length,
      )
  }

  const switchTab = () => {
    listChanging.current = true
    setTab(tab === "code" ? "chat" : "code")
    toTop()
    filter.clear()
    setCodeFilter("all")
    setSelectedKeys(new Set())
  }

  const toggleSelected = (keys: string[]) =>
    setSelectedKeys((selected) => toggleAll(selected, keys))

  const doOpen = ({ dir, sessionId }: Session) => {
    savedTab = tab
    pendingAction = { dir, sessionId }
    exit()
  }

  useInput(
    (input, key) => {
      // While typing, every key belongs to the term: the filter hook has it.
      if (filter.typing) return
      setNotice("")
      const item = itemUnderCursor()
      const session = item?.kind === "session" ? item.session : null
      const chat = session?.type === "chat" ? session : null
      const project = item?.kind === "group" && tab === "code" ? item : null

      if (key.leftArrow || key.rightArrow || key.tab) switchTab()
      if (key.return) {
        if (item?.kind === "new") setMode("new")
        if (session) doOpen(session)
        if (project) doOpen(project.sessions[0]!)
      }
      if (input === " ") {
        if (item?.kind === "group") toggleGroup(item.id)
        if (session) toggleSelected([sessionKey(session)])
      }
      if (input === "a" && !listChanging.current)
        toggleSelected(
          displayItems.flatMap((row) =>
            row.kind === "session" ? [sessionKey(row.session)] : [],
          ),
        )
      if (input === "d") {
        if (selected.length) confirmDelete(selected)
        else if (session) confirmDelete([session])
        else if (project)
          confirmDelete(
            sessions!.filter((s) => s.dir === project.id),
            project.label,
          )
      }
      if (input === "r" && session) openOn(session, "rename")
      if (input === "f" && chat) spawnSync(FOLDER_OPENER, [chat.dir])
      if (input === "m" && chat?.hasClaudeMd)
        try {
          const content = readFileSync(join(chat.dir, "CLAUDE.md"), "utf8")
          setPreviewContent(content.split("\n"))
          setPreviewScroll(0)
          setMode("preview-claude-md")
        } catch {}
      if (input === "p" && chat) {
        toggleSessionPin(stateKey(chat))
        updateLike(chat, (s) => ({ ...s, pinned: !s.pinned }))
      }
      if (input === "t" && chat) openOn(chat, "tag")
      if (input === "n" && tab === "code") {
        listChanging.current = true
        setCodeFilter((f) => (f === "all" ? "named" : "all"))
        setCursor(0)
      }
      if (input === "C") {
        setCleanItems(null)
        setMode("clean-confirm")
        findCleanItems().then(setCleanItems)
      }
      if (input === "M" && session?.type === "code") {
        setBrowseDir(dirname(session.dir))
        setWizCursor(0)
        openOn(session, "move-dest")
      }
    },
    { isActive: isListActive },
  )
  // `esc` clears a selection first, then a kept filter, and never quits.
  useAppKeys({
    isActive: isListActive && !filter.typing,
    onQuit: exit,
    onBack: () => {
      if (selected.length) setSelectedKeys(new Set())
      else if (filter.active) filter.clear()
      else return false
      return true
    },
  })

  const deleteDoomed = async () => {
    setMode("working")
    // Deleting blocks everything, so the screen has to say so first.
    await sleep(50)
    const outcomes = deleteSessions(doomedSessions, doomed?.force)
    const kept = doomedSessions.filter((s) => outcomes.get(s) !== "done")
    // By id: a copy of the same session in another folder went with it.
    const idOf = (s: Session) => s.sessionId ?? s.dir
    const gone = new Set(
      doomedSessions.filter((s) => !kept.includes(s)).map(idOf),
    )
    updateSessionsInPlace((current) =>
      current.filter((s) => !gone.has(idOf(s))),
    )
    // Keys pressed meanwhile arrive now. A second y among them must not count as
    // the answer to a warning nobody has seen.
    await sleep(50)
    if (!kept.length) return leaveDelete()

    const reasons = new Set(outcomes.values())
    const deleted = doomedSessions.length - kept.length
    setDoomed({
      ...doomed,
      keys: new Set(kept.map(sessionKey)),
      force: reasons.has("recent"),
      notice: [
        deleted && `${deleted} deleted, ${kept.length} kept`,
        reasons.has("running") && "still running, close it first",
        reasons.has("failed") && "some files could not be removed",
        reasons.has("recent") && "active moments ago, y again deletes anyway",
      ]
        .filter(Boolean)
        .join(" · "),
    })
    setMode("confirm-delete")
  }
  const leaveDelete = () => {
    setDoomed(null)
    setMode("list")
  }

  useInput(
    (input, key) => {
      // Nothing is confirmed before the screen can say what it is.
      if (input === "y" && !onlyDoomed?.unread) void deleteDoomed()
      if (input === "n" || key.escape) leaveDelete()
    },
    { isActive: mode === "confirm-delete" },
  )

  useInput(
    (_, key) => {
      if (key.upArrow) setPreviewScroll((s) => Math.max(0, s - 1))
      if (key.downArrow)
        setPreviewScroll((s) =>
          Math.min(Math.max(0, previewContent.length - listHeight), s + 1),
        )
      if (key.escape) setMode("list")
    },
    { isActive: mode === "preview-claude-md" },
  )

  const goToMoveConfirm = (toDir: string) => {
    if (!target) return
    setMoveToDir(toDir)
    setMoveAnalysis(null)
    setMode("move-confirm")
    const analysis = ++analysisCount.current
    void analyzeSessionMove(target).then((result) => {
      if (analysis === analysisCount.current) setMoveAnalysis(result)
    })
  }

  const move = async (session: Session) => {
    setMode("working")
    const { ok, error } = await moveSession(session, moveToDir)
    setNotice(ok ? `✓ moved to ${shortPath(moveToDir)}` : `not moved: ${error}`)
    if (ok) void reload()
    setCursor(0)
    setMode("list")
  }

  const hasParent = dirname(browseDir) !== browseDir
  const browse = (dir: string) => {
    setBrowseDir(dir)
    setWizCursor(0)
  }
  useInput(
    (_, key) => {
      const folder = destBrowseFolders[wizCursor - (hasParent ? 1 : 0)]
      const last = destBrowseFolders.length + (hasParent ? 1 : 0)
      const isUp = hasParent && wizCursor === 0
      if (key.upArrow) setWizCursor((c) => Math.max(0, c - 1))
      if (key.downArrow) setWizCursor((c) => Math.min(last, c + 1))
      if (key.escape) setMode("list")
      if (key.leftArrow || (key.return && isUp)) browse(dirname(browseDir))
      else if (key.rightArrow && folder) browse(folder)
      else if (key.return && folder) goToMoveConfirm(folder)
      else if (key.return) setMode("move-dest-input")
    },
    { isActive: mode === "move-dest" },
  )

  useInput(
    (input, key) => {
      if (input === "n" || key.escape) setMode("move-dest")
      // The screen must first say what moves, and what the move leaves behind.
      if (target && !target.unread && moveAnalysis && input === "y")
        void move(target)
    },
    { isActive: mode === "move-confirm" },
  )

  const visibleItems =
    mode === "list"
      ? displayItems.slice(scrollOffset, scrollOffset + listHeight)
      : []

  const doomedVisible = doomedSessions.slice(0, Math.max(1, listHeight - 6))
  const doomedHidden = doomedSessions.length - doomedVisible.length

  const renderContent = () => {
    if (!sessions)
      return (
        <Box paddingX={2} gap={1}>
          <Text dimColor>loading…</Text>
        </Box>
      )

    if (mode === "working")
      return (
        <Box paddingX={2}>
          <Text dimColor>working…</Text>
        </Box>
      )

    const toList = () => setMode("list")

    if (mode === "new")
      return (
        <Prompt
          title="New chat"
          hint="enter to start · esc to cancel"
          onCancel={toList}
          onSubmit={(name) => {
            if (!name) return toList()
            const dir = join(CHATS_DIR, randomUUID())
            saveSessionLabel(dir, name)
            savedTab = tab
            pendingAction = { dir, name }
            exit()
          }}
        />
      )

    if (mode === "rename" && target)
      return (
        <Prompt
          title="Rename"
          detail={target.path}
          initial={target.unread ? "" : target.label}
          onCancel={toList}
          onSubmit={(name) => {
            toList()
            if (!name) return
            saveSessionLabel(stateKey(target), name)
            updateLike(target, (s) => named(s, name))
          }}
        />
      )

    if (mode === "tag" && target)
      return (
        <Prompt
          title="Tag"
          detail={labelOf(target)}
          hint="enter to save · empty to remove · esc to cancel"
          initial={target.tag}
          onCancel={toList}
          onSubmit={(tag) => {
            toList()
            saveSessionTag(stateKey(target), tag)
            updateLike(target, (s) => ({ ...s, tag }))
          }}
        />
      )

    if (mode === "confirm-delete" && doomed) {
      const warning = preview?.isRunning
        ? "still running, close it first"
        : preview?.isRecent
          ? "active moments ago, may still be open"
          : ""
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text wrap="truncate-end">
            {onlyDoomed ? "Remove " : "Delete "}
            <Text color="red" bold>
              {onlyDoomed
                ? labelOf(onlyDoomed)
                : count(doomedSessions.length, "session")}
            </Text>
            {doomed.project && ` for ${doomed.project}`}?
          </Text>
          {onlyDoomed && <Text dimColor>{onlyDoomed.path}</Text>}
          {preview && (
            <Text dimColor>
              {count(preview.files, "file or folder", "files and folders")},{" "}
              {formatBytes(preview.bytes)}
              {preview.prompts > 0 &&
                ` · ${count(preview.prompts, "prompt history line")}`}
            </Text>
          )}
          <Text dimColor>
            {doomedSessions.some((s) => isManagedChatDir(s.dir))
              ? "the chat folder goes too, with everything in it"
              : "session history only, project folders are untouched"}
          </Text>
          {(doomed.notice || warning) && (
            <Text color={doomed.notice ? "red" : "yellow"}>
              {doomed.notice || warning}
            </Text>
          )}
          {!onlyDoomed && (
            <Box flexDirection="column" marginTop={1}>
              {doomedVisible.map((s) => (
                <Box key={sessionKey(s)} gap={1}>
                  <Text color="gray">·</Text>
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text dimColor wrap="truncate-end">
                      {labelOf(s)}
                    </Text>
                  </Box>
                  <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
                    <Text dimColor>{s.ago}</Text>
                  </Box>
                </Box>
              ))}
              {doomedHidden > 0 && (
                <Text dimColor> and {doomedHidden} more</Text>
              )}
            </Box>
          )}
          <Box marginTop={1}>
            <Hint pairs={CONFIRM} />
          </Box>
        </Box>
      )
    }

    if (mode === "preview-claude-md") {
      const visibleLines = previewContent.slice(
        previewScroll,
        previewScroll + listHeight,
      )
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold>CLAUDE.md</Text>
          <Box flexDirection="column" marginTop={1}>
            {visibleLines.map((line, i) => (
              <Text key={previewScroll + i} wrap="truncate-end">
                {line || " "}
              </Text>
            ))}
          </Box>
          <Box marginTop={1}>
            <Hint
              pairs={[
                ["↑↓", "scroll"],
                ["esc", "close"],
              ]}
            />
          </Box>
        </Box>
      )
    }

    if (mode === "move-dest" && target) {
      const sessionDirs = new Set(sessions.map((s) => s.dir))
      const { start, items } = windowed(
        [
          ...(hasParent ? ["../"] : []),
          ...destBrowseFolders,
          "+ New folder or other path…",
        ],
        wizCursor,
        listHeight,
      )
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold wrap="truncate-end">
            Move <Text dimColor>{labelOf(target)}</Text>
          </Text>
          <Text dimColor>in {shortPath(browseDir)}</Text>
          <Box flexDirection="column" marginTop={1}>
            {items.map((row, i) => {
              const sel = start + i === wizCursor
              const isFolder = destBrowseFolders.includes(row)
              const color = isFolder ? "white" : row === "../" ? "gray" : "cyan"
              return (
                <Box key={row} gap={1}>
                  <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text color={sel ? SEL_COLOR : color} wrap="truncate-end">
                      {isFolder ? `${kebabLabel(row)}/` : row}
                    </Text>
                  </Box>
                  {sessionDirs.has(row) && <Text dimColor>sessions</Text>}
                </Box>
              )
            })}
          </Box>
          <Box marginTop={1}>
            <Hint
              pairs={[
                ["↑↓", "nav"],
                ["→", "open"],
                ["←", "up"],
                ["enter", "select"],
                ["esc", "back"],
              ]}
            />
          </Box>
        </Box>
      )
    }

    if (mode === "move-dest-input")
      return (
        <Prompt
          title="Move to"
          detail={`a new folder in ${shortPath(browseDir)}, or a full path (~ works)`}
          hint="enter to continue · esc to go back"
          onCancel={() => setMode("move-dest")}
          onSubmit={(path) =>
            path
              ? goToMoveConfirm(
                  resolve(browseDir, path.replace(/^~(?=$|[\\/])/, HOME)),
                )
              : setMode("move-dest")
          }
        />
      )

    if (mode === "move-confirm" && target) {
      const refs = moveAnalysis?.embeddedRefs ?? 0
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text wrap="truncate-end">
            Move{" "}
            <Text color={SEL_COLOR} bold>
              {labelOf(target)}
            </Text>
            ?
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>from {target.path}</Text>
            <Text dimColor>to {shortPath(moveToDir)}</Text>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>
              rewrites cwd on {moveAnalysis?.lineCount ?? "…"} lines · updates{" "}
              {shortPath(CLAUDE_JSON)}
            </Text>
            {refs > 0 && (
              <Text color="yellow">
                ⚠ {refs} embedded path reference{refs === 1 ? "" : "s"} to the
                old folder won't be rewritten
              </Text>
            )}
          </Box>
          <Box marginTop={1}>
            <Hint pairs={CONFIRM} />
          </Box>
        </Box>
      )
    }

    if (mode === "clean-confirm")
      return (
        <CleanConfirm
          items={cleanItems}
          height={Math.max(1, rows - HEADER_ROWS - CLEAN_CHROME_ROWS)}
          onConfirm={async (selected) => {
            setMode("working")
            const failed = await runClean(
              selected,
              findCleanItems,
              removeCleanItems,
            )
            if (failed) setNotice(failedNotice(failed))
            setMode("list")
            void reload()
          }}
          onCancel={() => setMode("list")}
        />
      )

    return (
      <>
        {visibleItems.map((item, vi) => {
          const i = scrollOffset + vi
          const sel = i === cursor
          if (item.kind === "new") {
            return (
              <Box key="new" flexDirection="column">
                <Box paddingX={2} gap={1}>
                  <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                  <Text color={sel ? SEL_COLOR : "white"} bold={sel}>
                    + New chat
                  </Text>
                </Box>
                <Text> </Text>
              </Box>
            )
          }
          if (item.kind === "group") {
            const isProject = tab === "code"
            return (
              <Box key={item.id} paddingLeft={2} gap={1}>
                <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                <Text color="gray">{item.isOpen ? "-" : "+"}</Text>
                <Text color={sel ? SEL_COLOR : isProject ? "green" : "blue"}>
                  {isProject ? ICON_CODE : "#"}
                </Text>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text
                    color={sel ? SEL_COLOR : "white"}
                    bold
                    wrap="truncate-end"
                  >
                    {item.label}
                    {item.sessions.length > 1 && (
                      <Text
                        color={sel ? SEL_COLOR : "gray"}
                      >{` (${item.sessions.length})`}</Text>
                    )}
                  </Text>
                </Box>
                {!item.isOpen && (
                  <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
                    <Text dimColor>{item.sessions[0]!.ago}</Text>
                  </Box>
                )}
              </Box>
            )
          }
          const s = item.session
          const indent = tab === "code" ? 6 : !s.pinned && s.tag ? 4 : 2
          const picked = selectedKeys.has(sessionKey(s))
          const marker = (
            <Text color={picked ? "yellow" : sel ? "green" : "gray"}>
              {sel ? "›" : picked ? "✓" : s.type === "chat" ? " " : "·"}
            </Text>
          )
          const textColor = sel ? SEL_COLOR : picked ? "yellow" : undefined
          return (
            <Box
              key={`${s.dir}-${s.sessionId ?? s.label}`}
              paddingLeft={indent}
              gap={1}
            >
              {marker}
              {s.type === "chat" && (
                <Text color={sel ? SEL_COLOR : "magenta"}>{ICON_CHAT}</Text>
              )}
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                {s.unread ? (
                  <Text color={textColor} dimColor={!sel}>
                    reading…
                  </Text>
                ) : s.type === "code" && s.title && s.prompt ? (
                  <Text wrap="truncate-end">
                    <Text color={textColor ?? "cyan"} bold>
                      {s.title}
                    </Text>
                    <Text color={textColor ?? "white"}> · {s.prompt}</Text>
                  </Text>
                ) : (
                  <Text
                    color={textColor ?? "white"}
                    bold={s.type === "chat"}
                    wrap="truncate-end"
                  >
                    {s.label}
                  </Text>
                )}
              </Box>
              {s.pinned && (
                <Box flexShrink={0} marginRight={1}>
                  <Text color={sel ? "yellow" : "gray"} dimColor={!sel}>
                    ★
                  </Text>
                </Box>
              )}
              {s.hasClaudeMd && (
                <Box flexShrink={0} marginRight={1}>
                  <Text color={sel ? "cyan" : "gray"} dimColor={!sel}>
                    md
                  </Text>
                </Box>
              )}
              <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
                <Text dimColor>{s.ago}</Text>
              </Box>
            </Box>
          )
        })}
        <Box marginTop={1} paddingX={2}>
          <Hint
            pairs={
              filter.typing
                ? filter.hints
                : [
                    ...contextHints(displayItems[cursor], tab, selected.length),
                    ...(tab === "code"
                      ? [["n", codeFilter === "named" ? "all" : "named"] as HintPair]
                      : []),
                    ...filter.hints,
                    ["q", "quit"],
                  ]
            }
          />
        </Box>
      </>
    )
  }

  return (
    <Box flexDirection="column" paddingY={1} width={columns}>
      <Box paddingX={2} gap={1} marginBottom={1}>
        <Text color={SEL_COLOR}>✻</Text>
        <Text bold>Claude</Text>
      </Box>
      <Box paddingX={2} gap={3} marginBottom={1}>
        {TABS.map(({ id, label, icon }) => (
          <Box key={id} gap={1}>
            <Text color={tab === id ? SEL_COLOR : "gray"}>{icon}</Text>
            <Text
              color={tab === id ? SEL_COLOR : "gray"}
              bold={tab === id}
              underline={tab === id}
            >
              {label}
            </Text>
          </Box>
        ))}
      </Box>
      <Box paddingX={2} marginBottom={1} gap={1}>
        {filter.active ? (
          <FilterBar
            term={filter.term}
            caret={filter.caret}
            typing={filter.typing}
            matches={
              new Set(
                displayItems.flatMap((i) =>
                  i.kind === "group"
                    ? i.sessions
                    : i.kind === "session"
                      ? i.session
                      : [],
                ),
              ).size
            }
          />
        ) : (
          <Text dimColor>/ search…</Text>
        )}
        {tab === "code" && codeFilter === "named" && (
          <Text color={SEL_COLOR}>named</Text>
        )}
        {selected.length > 0 && (
          <Text color="yellow">{selected.length} selected</Text>
        )}
        {unreadCount > 0 && (
          <Text dimColor>reading titles, {unreadCount} left</Text>
        )}
        {notice && (
          <Text color={notice.startsWith("✓") ? "green" : "red"}>{notice}</Text>
        )}
      </Box>
      {renderContent()}
    </Box>
  )
}

const hasPrompt = async (folder: string) => {
  if (!existsSync(folder)) return false
  for (const file of readdirSync(folder)) {
    if (!file.endsWith(".jsonl")) continue
    try {
      if (await readPromptFrom(join(folder, file))) return true
    } catch {
      // Unreadable is not empty: a wrong "no" here bins the chat folder.
      return true
    }
  }
  return false
}

mkdirSync(CHATS_DIR, { recursive: true })

if (process.argv[2] === "clean") {
  const { waitUntilExit } = render(<CleanApp />, { exitOnCtrlC: true })
  await waitUntilExit()
} else {
  while (true) {
    process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l")
    pendingAction = null

    const { waitUntilExit } = render(<App />, { exitOnCtrlC: true })
    await waitUntilExit()

    process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h")

    if (!pendingAction) break

    const { dir, sessionId, name } = pendingAction
    mkdirSync(dir, { recursive: true })
    if (name) writeFileSync(join(dir, "CLAUDE.md"), `# ${name}\n`)
    const args = sessionId
      ? ["--resume", sessionId]
      : name
        ? ["--name", name]
        : []
    // Not chdir: Windows cannot bin a folder that the app itself is in.
    const { error } = spawnSync("claude", args, { cwd: dir, stdio: "inherit" })
    if (error) {
      console.error(`Could not start claude: ${error.message}`)
      process.exit(1)
    }

    // Only a folder made for this chat is taken back when nothing was said.
    // Claude Code names its history after the real path.
    if (name && !(await hasPrompt(historyFolder(realpathSync(dir))))) {
      trashPaths([dir])
      removeSessionLabel(dir)
    }
  }
}

// Titles may still be loading; nothing is left to wait for.
process.exit()
