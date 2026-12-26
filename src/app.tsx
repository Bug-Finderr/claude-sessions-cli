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
  removeSessionLabel,
  saveSessionLabel,
  saveSessionTag,
  sessionKey,
  shortPath,
  stateKey,
  toggleSessionPin,
  withKnownMeta,
} from "./sessions"
import type { MoveAnalysis, Session } from "./sessions"
import { readMetas, readPromptFrom } from "./transcripts"

const unknownFlag = process.argv.slice(2).find((arg) => arg.startsWith("-"))
if (unknownFlag) {
  console.error(`Unknown option: ${unknownFlag}`)
  process.exit(1)
}

const ICON_CHAT = "󰭹"
const ICON_CODE = ""

const SEL_COLOR = "#FF8C00"
// Rows taken around each list, plus one spare: Ink clears the whole screen when
// a frame fills the terminal, or stops filling it.
const HEADER_ROWS = 8
const LIST_CHROME_ROWS = 11
const CLEAN_CHROME_ROWS = 7
const FILL_INTERVAL = 80
const REFRESH_INTERVAL = 5000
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

// The rows around the folders when choosing where to move a session.
const PARENT = "../"
const OTHER_PATH = "+ New folder or other path…"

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

type Launch = { dir: string; sessionId?: string; name?: string }
let pendingLaunch: Launch | undefined
let savedTab: Tab = "code"

const clamp = (n: number, low: number, high: number) =>
  Math.max(low, Math.min(high, n))

const windowed = <T,>(rows: T[], cursor: number, height: number) => {
  const start = clamp(cursor - Math.floor(height / 2), 0, rows.length - height)
  return { start, items: rows.slice(start, start + height) }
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
      {fitHints([...new Map(pairs)], columns - CONTENT_PADDING).map(
        ([key, desc]) => (
          <Box key={key} gap={1}>
            <Text color="white">{key}</Text>
            <Text dimColor>{desc}</Text>
          </Box>
        ),
      )}
    </Box>
  )
}

const Pointer = ({
  sel,
  color = "green",
}: {
  sel: boolean
  color?: string
}) => <Text color={color}>{sel ? "›" : " "}</Text>

const Ago = ({ session }: { session: Session }) => (
  <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
    <Text dimColor>{session.ago}</Text>
  </Box>
)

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
  const rows = cleanRows(items)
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
        {visible.map(({ reason, ids, item }, vi) => {
          const sel = start + vi === state.cursor
          const checked = ids.filter((id) => state.selected.has(id)).length
          const mark = !checked ? "[ ]" : checked === ids.length ? "[x]" : "[-]"
          const color = checked ? (REASON_COLOR[reason] ?? "white") : "gray"
          return (
            <Box key={item?.id ?? reason} gap={1}>
              <Pointer sel={sel} color="cyan" />
              <Box flexShrink={0} paddingLeft={item ? 2 : 0}>
                <Text color={color}>{mark}</Text>
              </Box>
              <Box flexGrow={1}>
                {item ? (
                  <Text
                    color={sel ? "cyan" : undefined}
                    dimColor={!sel && !checked}
                    wrap="truncate-middle"
                  >
                    {item.label}
                  </Text>
                ) : (
                  <Text color={color} bold wrap="truncate-middle">
                    {reason} · {checked}/{ids.length}
                  </Text>
                )}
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
const CleanScreen = ({
  height,
  onConfirm,
  onCancel,
}: {
  height: number
  onConfirm: (selected: CleanItem[]) => void
  onCancel: () => void
}) => {
  const [items, setItems] = useState<CleanItem[]>()
  useEffect(() => {
    void findCleanItems().then(setItems)
  }, [])

  if (!items) return <Text dimColor> scanning…</Text>
  return (
    <CleanList
      items={items}
      height={height}
      onConfirm={(selected) => {
        setItems(undefined)
        onConfirm(selected)
      }}
      onCancel={onCancel}
    />
  )
}

const failedNotice = (failed: number) =>
  `${count(failed, "entry", "entries")} could not be removed`

const CleanApp = () => {
  const { exit } = useApp()
  const { rows } = useWindowSize()
  const [failed, setFailed] = useState<number>()

  if (failed) return <Text color="red"> {failedNotice(failed)}</Text>
  if (failed === 0) return <Text color="green"> done</Text>
  return (
    <CleanScreen
      height={Math.max(1, rows - CLEAN_CHROME_ROWS)}
      onConfirm={async (selected) => {
        setFailed(await runClean(selected))
        setTimeout(exit, 300)
      }}
      onCancel={exit}
    />
  )
}

const App = () => {
  const { exit } = useApp()
  const { columns, rows } = useWindowSize()
  const [loaded, setLoaded] = useState<Session[]>()
  const sessions = loaded ?? []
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
    | "clean"
    | "preview-claude-md"
    | "move-dest"
    | "move-dest-input"
    | "move-confirm"
  >("list")
  const toList = () => setMode("list")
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
  }>({ keys: new Set() })
  const [previewContent, setPreviewContent] = useState<string[]>([])
  const [previewScroll, setPreviewScroll] = useState(0)
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(new Set())
  const [codeFilter, setCodeFilter] = useState<CodeFilter>("all")
  const [wizCursor, setWizCursor] = useState(0)
  const [moveToDir, setMoveToDir] = useState("")
  const [browseDir, setBrowseDir] = useState(HOME)
  const [moveAnalysis, setMoveAnalysis] = useState<MoveAnalysis>()
  const analysisCount = useRef(0)

  const unreadCount = sessions.filter((s) => s.unread).length

  // "New chat" is followed by a blank row.
  const chromeRows = LIST_CHROME_ROWS + (tab === "chat" ? 1 : 0)
  const listHeight = Math.max(1, rows - chromeRows)

  const isListActive = mode === "list" && !!loaded
  // Several keys can arrive before the next render, so the cursor is also in a
  // ref, and a key that acts on a row is ignored while the rows are changing.
  const [cursor, setCursorState] = useState(0)
  const liveCursor = useRef(0)
  const listChanging = useRef(false)
  useLayoutEffect(() => {
    listChanging.current = false
  })
  const setCursor = (next: number) => {
    liveCursor.current = next
    setCursorState(next)
  }

  const filter = useFilterMode({
    isActive: isListActive,
    onChange: () => setCursor(0),
  })
  const search = filter.term ?? ""

  const build = (from: Session[]) =>
    buildDisplayItems(tab, from, search, openGroups, codeFilter)
  const displayItems = useMemo(
    () => build(sessions),
    [loaded, tab, search, openGroups, codeFilter],
  )

  // Keeps the cursor in view, and no empty rows below a list that got shorter.
  const scroll = useRef(0)
  scroll.current = clamp(
    clamp(scroll.current, 0, displayItems.length - listHeight),
    cursor - listHeight + 1,
    cursor,
  )

  // ↑↓ always walk the list; j/k only when they are not letters in the term.
  useInput(
    (input, key) => {
      const moveBy = (delta: number) =>
        setCursor(clamp(liveCursor.current + delta, 0, displayItems.length - 1))
      if (key.upArrow || (input === "k" && !filter.typing)) moveBy(-1)
      if (key.downArrow || (input === "j" && !filter.typing)) moveBy(1)
    },
    { isActive: isListActive },
  )
  const itemUnderCursor = () =>
    listChanging.current ? undefined : displayItems[liveCursor.current]

  const rendered = { displayItems, cursor, build }
  const view = useRef(rendered)
  view.current = rendered

  // New titles can add rows above the cursor. The cursor and the scroll follow
  // their row, except at the very top, where new rows should come into view.
  const sessionsRef = useRef(sessions)
  const updateSessions = (change: (current: Session[]) => Session[]) => {
    sessionsRef.current = change(sessionsRef.current)
    setLoaded(sessionsRef.current)

    const { displayItems: before, cursor: from, build } = view.current
    const after = build(sessionsRef.current)
    const key = itemKey(before[from])
    const to = after.findIndex((i) => itemKey(i) === key)
    if (to === from) return
    if (to === -1)
      return setCursor(clamp(liveCursor.current, 0, after.length - 1))
    setCursor(Math.max(0, liveCursor.current + to - from))
    if (scroll.current) scroll.current = Math.max(0, scroll.current + to - from)
  }

  // Every session in a chat folder shares its name, pin and tag.
  const updateLike = (session: Session, change: (s: Session) => Session) =>
    updateSessions((current) =>
      current.map((s) => (stateKey(s) === stateKey(session) ? change(s) : s)),
    )

  const loadCount = useRef(0)
  const fillTimer = useRef<NodeJS.Timeout>(undefined)

  const fill = () => {
    fillTimer.current = undefined
    updateSessions((current) => current.map(withKnownMeta))
  }

  const reload = async () => {
    const load = ++loadCount.current
    const isStale = () => load !== loadCount.current
    const found = await loadSessions()
    if (isStale()) return
    updateSessions(() => found)
    await readMetas(
      found.flatMap((s) => s.unread ?? []),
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

  // Picks up what other terminals start and continue. The rows change only once
  // everything is read, and not when they changed here meanwhile.
  const refresh = async () => {
    const before = sessionsRef.current
    const isStale = () => sessionsRef.current !== before
    const found = await loadSessions()
    await readMetas(found.flatMap((s) => s.unread ?? []), () => {}, isStale)
    if (!isStale()) updateSessions(() => found.map(withKnownMeta))
  }
  const isSettled = isListActive && !unreadCount
  useEffect(() => {
    if (!isSettled) return
    const timer = setInterval(() => void refresh(), REFRESH_INTERVAL)
    return () => clearInterval(timer)
  }, [isSettled])

  const target =
    opened &&
    (sessions.find((s) => sessionKey(s) === sessionKey(opened)) ?? opened)
  const openOn = (session: Session, next: "rename" | "tag" | "move-dest") => {
    setOpened(session)
    setMode(next)
  }

  const withKeys = (keys: ReadonlySet<string>) =>
    sessions.filter((s) => keys.has(sessionKey(s)))
  const selected = withKeys(selectedKeys)
  const doomedSessions = withKeys(doomed.keys)
  const onlyDoomed =
    doomedSessions.length === 1 && !doomed.project
      ? doomedSessions[0]
      : undefined
  const doomedId = onlyDoomed?.sessionId
  const preview = useMemo(
    () => (doomedId ? previewDeletion(doomedId) : undefined),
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

  // One project is open at a time, so opening one closes the rows of another.
  const toggleGroup = (id: string) => {
    listChanging.current = true
    const others = tab === "chat" ? [...openGroups].filter((g) => g !== id) : []
    setOpenGroups(new Set(openGroups.has(id) ? others : [...others, id]))
    if (tab === "code") {
      const above = displayItems.slice(0, liveCursor.current)
      setCursor(above.filter((i) => i.kind === "group").length)
    }
  }

  const switchTab = () => {
    listChanging.current = true
    setTab(tab === "code" ? "chat" : "code")
    setCursor(0)
    filter.clear()
    setCodeFilter("all")
    setSelectedKeys(new Set())
  }

  const toggleSelected = (keys: string[]) =>
    setSelectedKeys((selected) => toggleAll(selected, keys))

  const launch = (next: Launch) => {
    savedTab = tab
    pendingLaunch = next
    exit()
  }

  useInput(
    (input, key) => {
      // While typing, every key belongs to the term: the filter hook has it.
      if (filter.typing) return
      setNotice("")
      const item = itemUnderCursor()
      const session = item?.kind === "session" ? item.session : undefined
      const chat = session?.type === "chat" ? session : undefined
      const project =
        item?.kind === "group" && tab === "code" ? item : undefined

      if (key.leftArrow || key.rightArrow || key.tab) switchTab()
      if (key.return) {
        if (item?.kind === "new") setMode("new")
        if (session) launch(session)
        if (project) launch(project.sessions[0]!)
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
            sessions.filter((s) => s.dir === project.id),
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
      if (input === "C") setMode("clean")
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
    onBack: () =>
      selected.length ? setSelectedKeys(new Set()) : filter.clear(),
  })

  // What follows blocks everything, so the screen has to say so first.
  const showWorking = () => {
    setMode("working")
    return sleep(50)
  }

  const deleteDoomed = async () => {
    await showWorking()
    const outcomes = deleteSessions(doomedSessions, doomed.force)
    const kept = doomedSessions.filter((s) => outcomes.get(s) !== "done")
    // By id: a copy of the same session in another folder went with it.
    const idOf = (s: Session) => s.sessionId ?? s.dir
    const gone = new Set(
      doomedSessions.filter((s) => !kept.includes(s)).map(idOf),
    )
    updateSessions((current) => current.filter((s) => !gone.has(idOf(s))))
    // Keys pressed meanwhile arrive now. A second y among them must not count as
    // the answer to a warning nobody has seen.
    await sleep(50)
    if (!kept.length) return toList()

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
        reasons.has("too long") &&
          "a path in the chat folder is too long for the recycle bin, remove it by hand",
        reasons.has("recent") && "active moments ago, y again deletes anyway",
      ]
        .filter(Boolean)
        .join(" · "),
    })
    setMode("confirm-delete")
  }

  useInput(
    (input, key) => {
      // Nothing is confirmed before the screen can say what it is.
      if (input === "y" && !onlyDoomed?.unread) void deleteDoomed()
      if (input === "n" || key.escape) toList()
    },
    { isActive: mode === "confirm-delete" },
  )

  useInput(
    (_, key) => {
      if (key.upArrow) setPreviewScroll((s) => Math.max(0, s - 1))
      if (key.downArrow)
        setPreviewScroll((s) =>
          clamp(s + 1, 0, previewContent.length - listHeight),
        )
      if (key.escape) toList()
    },
    { isActive: mode === "preview-claude-md" },
  )

  const goToMoveConfirm = (toDir: string) => {
    if (!target) return
    setMoveToDir(toDir)
    setMoveAnalysis(undefined)
    setMode("move-confirm")
    const analysis = ++analysisCount.current
    void analyzeSessionMove(target).then((result) => {
      if (analysis === analysisCount.current) setMoveAnalysis(result)
    })
  }

  const move = async (session: Session) => {
    await showWorking()
    const { ok, error } = await moveSession(session, moveToDir)
    setNotice(ok ? `✓ moved to ${shortPath(moveToDir)}` : `not moved: ${error}`)
    if (ok) void reload()
    setCursor(0)
    toList()
  }

  const parentDir = dirname(browseDir)
  const destRows = [
    ...(parentDir === browseDir ? [] : [PARENT]),
    ...destBrowseFolders,
    OTHER_PATH,
  ]
  const browse = (dir: string) => {
    setBrowseDir(dir)
    setWizCursor(0)
  }
  useInput(
    (_, key) => {
      const row = destRows[wizCursor]!
      if (key.upArrow) setWizCursor((c) => Math.max(0, c - 1))
      if (key.downArrow)
        setWizCursor((c) => Math.min(destRows.length - 1, c + 1))
      if (key.escape) toList()
      if (key.leftArrow || (key.return && row === PARENT)) browse(parentDir)
      else if (key.return && row === OTHER_PATH) setMode("move-dest-input")
      else if (key.return) goToMoveConfirm(row)
      else if (key.rightArrow && destBrowseFolders.includes(row)) browse(row)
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

  const renderContent = () => {
    if (!loaded || mode === "working")
      return (
        <Box paddingX={2}>
          <Text dimColor>{loaded ? "working…" : "loading…"}</Text>
        </Box>
      )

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
            launch({ dir, name })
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

    if (mode === "confirm-delete") {
      const isLastOfChat = ({ dir }: Session) =>
        isManagedChatDir(dir) &&
        sessions.every((s) => s.dir !== dir || doomedSessions.includes(s))
      const visible = doomedSessions.slice(0, Math.max(1, listHeight - 6))
      const hidden = doomedSessions.length - visible.length
      const warning = preview?.isRunning
        ? "still running, close it first"
        : preview?.isRecent && "active moments ago, may still be open"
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
            {doomedSessions.some(isLastOfChat)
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
              {visible.map((s) => (
                <Box key={sessionKey(s)} gap={1}>
                  <Text color="gray">·</Text>
                  <Box flexGrow={1}>
                    <Text dimColor wrap="truncate-end">
                      {labelOf(s)}
                    </Text>
                  </Box>
                  <Ago session={s} />
                </Box>
              ))}
              {hidden > 0 && <Text dimColor> and {hidden} more</Text>}
            </Box>
          )}
          <Box marginTop={1}>
            <Hint pairs={CONFIRM} />
          </Box>
        </Box>
      )
    }

    if (mode === "preview-claude-md")
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold>CLAUDE.md</Text>
          <Box flexDirection="column" marginTop={1}>
            {previewContent
              .slice(previewScroll, previewScroll + listHeight)
              .map((line, i) => (
                <Text key={i} wrap="truncate-end">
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

    if (mode === "move-dest" && target) {
      const sessionDirs = new Set(sessions.map((s) => s.dir))
      const height = Math.max(1, listHeight - 3)
      const { start, items } = windowed(destRows, wizCursor, height)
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
              const color = isFolder
                ? "white"
                : row === PARENT
                  ? "gray"
                  : "cyan"
              return (
                <Box key={row} gap={1}>
                  <Pointer sel={sel} />
                  <Box flexGrow={1}>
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
                ⚠ {count(refs, "embedded path reference")} to the old folder
                won't be rewritten
              </Text>
            )}
          </Box>
          <Box marginTop={1}>
            <Hint pairs={CONFIRM} />
          </Box>
        </Box>
      )
    }

    if (mode === "clean")
      return (
        <CleanScreen
          height={Math.max(1, rows - HEADER_ROWS - CLEAN_CHROME_ROWS)}
          onConfirm={async (chosen) => {
            await showWorking()
            const failed = await runClean(chosen)
            if (failed) setNotice(failedNotice(failed))
            toList()
            void reload()
          }}
          onCancel={toList}
        />
      )

    const first = scroll.current
    return (
      <>
        {displayItems.slice(first, first + listHeight).map((item, i) => {
          const sel = first + i === cursor
          if (item.kind === "new")
            return (
              <Box key="new" paddingX={2} gap={1} marginBottom={1}>
                <Pointer sel={sel} />
                <Text color={sel ? SEL_COLOR : "white"} bold={sel}>
                  + New chat
                </Text>
              </Box>
            )
          if (item.kind === "group") {
            const isProject = tab === "code"
            return (
              <Box key={item.id} paddingLeft={2} gap={1}>
                <Pointer sel={sel} />
                <Text color="gray">{item.isOpen ? "-" : "+"}</Text>
                <Text color={sel ? SEL_COLOR : isProject ? "green" : "blue"}>
                  {isProject ? ICON_CODE : "#"}
                </Text>
                <Box flexGrow={1}>
                  <Text
                    color={sel ? SEL_COLOR : "white"}
                    bold
                    wrap="truncate-end"
                  >
                    {item.label}
                    {item.sessions.length > 1 && (
                      <Text color={sel ? SEL_COLOR : "gray"}>
                        {` (${item.sessions.length})`}
                      </Text>
                    )}
                  </Text>
                </Box>
                {!item.isOpen && <Ago session={item.sessions[0]!} />}
              </Box>
            )
          }
          const s = item.session
          const isChat = s.type === "chat"
          const picked = selectedKeys.has(sessionKey(s))
          const textColor = sel ? SEL_COLOR : picked ? "yellow" : undefined
          return (
            <Box
              key={sessionKey(s)}
              paddingLeft={!isChat ? 6 : s.tag && !s.pinned ? 4 : 2}
              gap={1}
            >
              <Text color={picked ? "yellow" : sel ? "green" : "gray"}>
                {sel ? "›" : picked ? "✓" : isChat ? " " : "·"}
              </Text>
              {isChat && (
                <Text color={sel ? SEL_COLOR : "magenta"}>{ICON_CHAT}</Text>
              )}
              <Box flexGrow={1}>
                {s.unread ? (
                  <Text color={textColor} dimColor={!sel}>
                    reading…
                  </Text>
                ) : !isChat && s.title && s.prompt ? (
                  <Text wrap="truncate-end">
                    <Text color={textColor ?? "cyan"} bold>
                      {s.title}
                    </Text>
                    <Text color={textColor ?? "white"}> · {s.prompt}</Text>
                  </Text>
                ) : (
                  <Text
                    color={textColor ?? "white"}
                    bold={isChat}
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
              <Ago session={s} />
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
                      ? [
                          [
                            "n",
                            codeFilter === "named" ? "all" : "named",
                          ] as HintPair,
                        ]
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

const hasConversation = async (folder: string) => {
  if (!existsSync(folder)) return false
  for (const file of readdirSync(folder)) {
    if (!file.endsWith(".jsonl")) continue
    const path = join(folder, file)
    try {
      // A prompt that looks like markup is not recognized, but it has an answer.
      if (readFileSync(path).includes('"type":"assistant"')) return true
      if (await readPromptFrom(path)) return true
    } catch {
      // Unreadable is not empty: a wrong "no" here bins the chat folder.
      return true
    }
  }
  return false
}

mkdirSync(CHATS_DIR, { recursive: true })

if (process.argv[2] === "clean") {
  await render(<CleanApp />).waitUntilExit()
} else {
  while (true) {
    process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l")
    pendingLaunch = undefined
    await render(<App />).waitUntilExit()

    process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h")

    if (!pendingLaunch) break

    const { dir, sessionId, name } = pendingLaunch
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

    // Only a folder made for this chat is taken back, when nothing was said or
    // made in it. Claude Code names its history after the real path.
    const isBare = name && readdirSync(dir).every((f) => f === "CLAUDE.md")
    if (isBare && !(await hasConversation(historyFolder(realpathSync(dir))))) {
      trashPaths([dir])
      removeSessionLabel(dir)
    }
  }
}

// Titles may still be loading; nothing is left to wait for.
process.exit()
