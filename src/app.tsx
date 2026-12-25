import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react"
import { render, Box, Text, useInput, useApp, useWindowSize } from "ink"
import { FilterBar, useAppKeys, useFilterMode } from "@kud/ink-ui"
import TextInput from "ink-text-input"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "fs"
import { dirname, isAbsolute, join } from "path"
import { spawnSync } from "child_process"
import { randomUUID } from "crypto"
import { setTimeout as sleep } from "timers/promises"
import {
  cleanRows,
  initialCleanState,
  moveClean,
  runClean,
  selectedCleanItems,
  toggleAllClean,
  toggleCleanRow,
} from "./clean"
import type { CleanItem, CleanState } from "./clean"
import { discoverSession, formatBytes, trashPath } from "./complete-delete"
import { fitHints, HINT_GAP } from "./hints"
import type { HintPair } from "./hints"
import {
  CHATS_DIR,
  CLAUDE_ENV,
  CLAUDE_JSON,
  CLAUDE_PROJECTS,
  HOME,
  analyzeSessionMove,
  deleteSession,
  deleteSessions,
  findCleanItems,
  kebabLabel,
  loadSessions,
  moveSession,
  removeSessionLabel,
  saveSessionLabel,
  saveSessionTag,
  sessionKey,
  slugify,
  toProjectDirName,
  toggleSessionPin,
  withMeta,
} from "./sessions"
import type { MoveAnalysis, Session } from "./sessions"
import { readPromptFrom, requestMeta } from "./transcripts"
import type { TranscriptMeta } from "./transcripts"

const KNOWN_FLAGS = new Set(["--no-banner"])

const unknownFlag = process.argv
  .slice(2)
  .find((arg) => arg.startsWith("-") && !KNOWN_FLAGS.has(arg))
if (unknownFlag) {
  console.error(`Unknown option: ${unknownFlag}`)
  process.exit(1)
}

const ICON_CHAT = "󰭹"
const ICON_CODE = ""
const ICON_SCHEDULE = "󰥔"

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
const TABS: Tab[] = ["code", "chat", "schedule"]
const TAB_LABEL: Record<Tab, string> = {
  code: "Code",
  chat: "Chat",
  schedule: "Scheduled",
}
const TAB_ICON: Record<Tab, string> = {
  code: ICON_CODE,
  chat: ICON_CHAT,
  schedule: ICON_SCHEDULE,
}

type Tab = "code" | "chat" | "schedule"
type CodeFilter = "all" | "named"

type DisplayItem =
  | { kind: "new" }
  | {
      kind: "header"
      label: string
      dir: string
      expanded: boolean
      count: number
      recentSession: Session
    }
  | { kind: "session"; session: Session }
  | { kind: "tag-header"; label: string; expanded: boolean; count: number }

let sessionPreload: Promise<Session[]> | null = null

let pendingAction: {
  type: string
  dir: string
  sessionId?: string
  name?: string
} | null = null
let savedState: { tab: Tab; cursor: number } = { tab: "code", cursor: 0 }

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

const itemKey = (item: DisplayItem | undefined) => {
  if (!item) return undefined
  if (item.kind === "session") return `session:${sessionKey(item.session)}`
  if (item.kind === "header") return `header:${item.dir}`
  if (item.kind === "tag-header") return `tag:${item.label}`
  return "new"
}

const hasPrompt = async (claudeProjectDir: string) => {
  if (!existsSync(claudeProjectDir)) return false
  for (const file of readdirSync(claudeProjectDir)) {
    if (!file.endsWith(".jsonl")) continue
    try {
      if (await readPromptFrom(join(claudeProjectDir, file))) return true
    } catch {
      // Unreadable is not empty: a wrong "no" here bins the chat folder.
      return true
    }
  }
  return false
}

const buildDisplayItems = (
  tab: Tab,
  sessions: Session[],
  search: string,
  expandedProjects: Set<string>,
  expandedTags: Set<string>,
  codeFilter: CodeFilter = "all",
): DisplayItem[] => {
  const match = (s: Session) =>
    !search ||
    s.label.toLowerCase().includes(search.toLowerCase()) ||
    s.path.toLowerCase().includes(search.toLowerCase())

  if (tab === "chat") {
    const filtered = sessions.filter((s) => s.type === "chat").filter(match)
    const pinned = filtered.filter((s) => s.pinned)
    const tagged = filtered.filter((s) => !s.pinned && s.tag)
    const untagged = filtered.filter((s) => !s.pinned && !s.tag)

    const items: DisplayItem[] = [{ kind: "new" }]

    for (const s of pinned) items.push({ kind: "session", session: s })

    const tagGroups = new Map<string, Session[]>()
    for (const s of tagged) {
      if (!tagGroups.has(s.tag!)) tagGroups.set(s.tag!, [])
      tagGroups.get(s.tag!)!.push(s)
    }
    for (const [tag, group] of tagGroups) {
      const expanded = expandedTags.has(tag)
      items.push({
        kind: "tag-header",
        label: tag,
        expanded,
        count: group.length,
      })
      if (expanded)
        for (const s of group) items.push({ kind: "session", session: s })
    }

    for (const s of untagged) items.push({ kind: "session", session: s })

    return items
  }

  if (tab === "schedule") {
    return []
  }

  const filtered = sessions
    .filter((s) => s.type === "code")
    .filter(match)
    .filter((s) => codeFilter === "all" || Boolean(s.title))
  const groups = new Map<string, Session[]>()
  for (const s of filtered) {
    if (!groups.has(s.dir)) groups.set(s.dir, [])
    groups.get(s.dir)!.push(s)
  }
  const items: DisplayItem[] = []
  for (const [dir, group] of groups) {
    const expanded = expandedProjects.has(dir)
    items.push({
      kind: "header",
      label: group[0].projectLabel ?? group[0].path,
      dir,
      expanded,
      count: group.length,
      recentSession: group[0]!,
    })
    if (expanded) {
      for (const s of group) items.push({ kind: "session", session: s })
    }
  }
  return items
}

const contextHints = (
  item: DisplayItem | undefined,
  selectedCount: number,
): HintPair[] => {
  const nav: HintPair[] = [
    ["↑↓", "nav"],
    ["←→", "tab"],
  ]
  // with a selection, d always acts on it — whatever row the cursor is on
  const remove = (label: string): HintPair[] =>
    selectedCount
      ? [
          ["d", `delete ${selectedCount}`],
          ["esc", "clear"],
        ]
      : label
        ? [["d", label]]
        : []
  if (item?.kind === "new")
    return [...nav, ["enter", "new chat"], ...remove("")]
  if (item?.kind === "header")
    return [
      ...nav,
      ["enter", "open"],
      ["space", item.expanded ? "collapse" : "expand"],
      ...remove("delete all"),
    ]
  if (item?.kind === "tag-header")
    return [
      ...nav,
      ["space", item.expanded ? "collapse" : "expand"],
      ...remove(""),
    ]
  if (item?.kind === "session") {
    const s = item.session
    const pairs: HintPair[] = [
      ...nav,
      ["enter", "open"],
      ["space", "select"],
      ["a", "all"],
      ...remove("delete"),
    ]
    if (s.type === "chat") {
      pairs.push(["p", s.pinned ? "unpin" : "pin"])
      pairs.push(["t", "tag"])
    } else if (s.sessionId) {
      pairs.push(["r", "rename"])
      pairs.push(["M", "move"])
    }
    if (s.hasClaudeMd) pairs.push(["m", "md"])
    return pairs
  }
  return [...nav, ...remove("")]
}

// Every view indents its content by two cells on each side.
const CONTENT_PADDING = 4

const Hint = ({ pairs }: { pairs: HintPair[] }) => {
  const { columns } = useWindowSize()
  return (
    <Box gap={HINT_GAP}>
      {fitHints(pairs, columns - CONTENT_PADDING).map(([key, desc]) => (
        <Box key={key} gap={1}>
          <Text color="white">{key}</Text>
          <Text dimColor>{desc}</Text>
        </Box>
      ))}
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
  `${failed} ${failed === 1 ? "entry" : "entries"} could not be removed`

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
        const result = await runClean(selected, findCleanItems)
        setFailed(result.failed)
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
  // The row a layer (rename, tag) was opened on. Pinned, so rows that
  // arrive or move underneath never redirect the action to another session.
  const [targetKey, setTargetKey] = useState<string | null>(null)
  const [notice, setNotice] = useState("")
  const [loadingIndex, setLoadingIndex] = useState(0)
  const [tab, setTab] = useState<Tab>(savedState.tab)
  const [mode, setMode] = useState<
    | "list"
    | "new"
    | "rename"
    | "tag"
    | "confirm-delete"
    | "clean-confirm"
    | "preview-claude-md"
    | "move-dest"
    | "move-dest-input"
    | "move-confirm"
    | "move-done"
  >("list")
  const [newName, setNewName] = useState("")
  const [renameValue, setRenameValue] = useState("")
  const [cleanItems, setCleanItems] = useState<CleanItem[] | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(
    new Set(),
  )
  // Pinned like targetKey: one session, a selection, or all of a project (label).
  const [doomed, setDoomed] = useState<{
    keys: ReadonlySet<string>
    label?: string
    notice?: string
    // armed by a "recently active" refusal — the next y force-deletes.
    // force never bypasses a live PID marker, only the mtime heuristic.
    force?: boolean
  } | null>(null)
  const [previewContent, setPreviewContent] = useState<string[]>([])
  const [previewScroll, setPreviewScroll] = useState(0)
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    new Set(),
  )
  const [expandedTags, setExpandedTags] = useState<Set<string>>(new Set())
  const [tagValue, setTagValue] = useState("")
  const [scrollOffset, setScrollOffset] = useState(0)
  const [codeFilter, setCodeFilter] = useState<CodeFilter>("all")
  const [wizCursor, setWizCursor] = useState(0)
  const [moveSessionSel, setMoveSessionSel] = useState<Session | null>(null)
  const [moveToDir, setMoveToDir] = useState<string | null>(null)
  const [moveDestKind, setMoveDestKind] = useState<"new-subfolder" | "other">(
    "new-subfolder",
  )
  const [moveDestInput, setMoveDestInput] = useState("")
  const [browseDir, setBrowseDir] = useState<string>(HOME)
  const [moveAnalysis, setMoveAnalysis] = useState<MoveAnalysis | null>(null)
  const analysisCount = useRef(0)
  const [moveResult, setMoveResult] = useState<{
    ok: boolean
    error?: string
  } | null>(null)

  const LOADING_MESSAGES = [
    "Summoning your sessions…",
    "Reading the scrolls…",
    "Warming up the neurons…",
    "Herding your sessions…",
    "Consulting the oracle…",
    "Charging up…",
    "Loading memories…",
    "Almost there…",
  ]

  const unreadCount = useMemo(
    () => sessions?.filter((s) => s.unread).length ?? 0,
    [sessions],
  )

  useEffect(() => {
    if (sessions) return
    const id = setInterval(
      () => setLoadingIndex((i) => (i + 1) % LOADING_MESSAGES.length),
      600,
    )
    return () => clearInterval(id)
  }, [sessions])

  // One row to spare: Ink also clears when a frame stops filling the terminal.
  const CHROME_ROWS = 11
  // "New chat" is followed by a blank row.
  const listHeight = Math.max(1, rows - CHROME_ROWS - (tab === "chat" ? 1 : 0))

  const isListActive = mode === "list" && !!sessions
  // The filter needs the cursor to reset on a new term, but the cursor needs
  // the filtered length, so the reset reaches forward through a ref.
  const resetCursor = useRef(() => {})

  // Several keys can arrive before the next render. The cursor is therefore also
  // kept in a ref, and a key that acts on a row is ignored while the rows
  // themselves are about to change, rather than land on the wrong session.
  const [cursor, setCursorState] = useState(savedState.cursor)
  const liveCursor = useRef(cursor)
  const listChanging = useRef(false)
  useLayoutEffect(() => {
    listChanging.current = false
  })
  const setCursor = (next: number | ((current: number) => number)) => {
    liveCursor.current =
      typeof next === "function" ? next(liveCursor.current) : next
    setCursorState(liveCursor.current)
  }

  const filter = useFilterMode({
    isActive: isListActive,
    onChange: () => {
      listChanging.current = true
      resetCursor.current()
    },
  })
  const search = filter.term ?? ""

  const displayItems = useMemo(
    () =>
      sessions
        ? buildDisplayItems(
            tab,
            sessions,
            search,
            expandedProjects,
            expandedTags,
            codeFilter,
          )
        : [],
    [sessions, tab, search, expandedProjects, expandedTags, codeFilter],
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
  resetCursor.current = () => setCursor(0)

  const view = useRef({
    displayItems,
    cursor,
    build: (_: Session[]) => displayItems,
  })
  view.current = {
    displayItems,
    cursor,
    build: (next) =>
      buildDisplayItems(
        tab,
        next,
        search,
        expandedProjects,
        expandedTags,
        codeFilter,
      ),
  }

  const sessionsRef = useRef<Session[] | null>(null)
  const updateSessions = (change: (current: Session[]) => Session[]) => {
    sessionsRef.current = change(sessionsRef.current ?? [])
    setSessions(sessionsRef.current)
  }

  // New data may add rows above the cursor, when a filter starts matching titles
  // that have just been read. The cursor follows its row, and so does the scroll,
  // except at the very top, where new rows should come into view.
  const updateSessionsInPlace = (change: (current: Session[]) => Session[]) => {
    const { displayItems: before, cursor: from, build } = view.current
    updateSessions(change)
    const key = itemKey(before[from])
    const after = build(sessionsRef.current!)
    const to = after.findIndex((i) => itemKey(i) === key)
    if (to === -1 || to === from) return
    setCursor((c) => Math.max(0, c + to - from))
    const lastOffset = Math.max(0, after.length - listHeight)
    setScrollOffset((o) =>
      o === 0 ? 0 : Math.max(0, Math.min(lastOffset, o + to - from)),
    )
  }

  const isMounted = useRef(true)
  const arrived = useRef(new Map<string, TranscriptMeta>())
  const fillTimer = useRef<NodeJS.Timeout | null>(null)
  const loadCount = useRef(0)

  const fill = () => {
    fillTimer.current = null
    const metas = arrived.current
    arrived.current = new Map()
    updateSessionsInPlace((current) =>
      current.map((s) => {
        const meta = s.unread && metas.get(s.unread.path)
        return meta ? withMeta(s, meta) : s
      }),
    )
  }

  const reload = async (loading: Promise<Session[]> = loadSessions()) => {
    const load = ++loadCount.current
    const loaded = await loading
    if (!isMounted.current || load !== loadCount.current) return
    updateSessionsInPlace(() => loaded)
    for (const { unread } of loaded) {
      if (!unread) continue
      void requestMeta(unread).then((meta) => {
        if (!isMounted.current) return
        arrived.current.set(unread.path, meta)
        fillTimer.current ??= setTimeout(fill, FILL_INTERVAL)
      })
    }
  }

  useEffect(() => {
    isMounted.current = true
    void reload(sessionPreload ?? undefined)
    sessionPreload = null
    return () => {
      isMounted.current = false
      if (fillTimer.current) clearTimeout(fillTimer.current)
    }
  }, [])

  const moveTarget =
    sessions?.find(
      (s) => moveSessionSel && sessionKey(s) === sessionKey(moveSessionSel),
    ) ?? moveSessionSel
  const moveLabel = moveTarget?.unread ? "reading…" : moveTarget?.label

  const target = sessions?.find((s) => sessionKey(s) === targetKey) ?? null
  const openOn = (session: Session, next: "rename" | "tag") => {
    setTargetKey(sessionKey(session))
    setMode(next)
  }

  const withKeys = (keys?: ReadonlySet<string>) =>
    keys?.size ? (sessions?.filter((s) => keys.has(sessionKey(s))) ?? []) : []
  const selected = withKeys(selectedKeys)
  const doomedSessions = withKeys(doomed?.keys)
  const onlyDoomed =
    doomedSessions.length === 1 && !doomed?.label ? doomedSessions[0] : null
  const doomedId = onlyDoomed?.sessionId
  const discovery = useMemo(() => {
    try {
      return doomedId ? discoverSession(doomedId, CLAUDE_ENV) : null
    } catch {
      return null
    }
  }, [doomedId, doomed])

  const confirmDelete = (targets: Session[], label?: string) => {
    setDoomed({ keys: new Set(targets.map(sessionKey)), label })
    setMode("confirm-delete")
  }

  const moveFolders = useMemo(
    () =>
      sessions
        ? [
            ...new Set(
              sessions.filter((s) => s.type === "code").map((s) => s.dir),
            ),
          ]
        : [],
    [sessions],
  )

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

  useEffect(() => {
    if (cursor < scrollOffset) setScrollOffset(cursor)
    else if (cursor >= scrollOffset + listHeight)
      setScrollOffset(cursor - listHeight + 1)
  }, [cursor, listHeight])

  useEffect(() => {
    setScrollOffset(0)
  }, [tab, search])

  const toggleExpand = (dir: string) =>
    setExpandedProjects((prev) => {
      if (prev.has(dir)) return new Set()
      return new Set([dir])
    })

  const toggleExpandTag = (tag: string) =>
    setExpandedTags((prev) => {
      if (prev.has(tag)) {
        const n = new Set(prev)
        n.delete(tag)
        return n
      }
      return new Set([...prev, tag])
    })

  const cycleTab = (dir: 1 | -1) => {
    const next = TABS[(TABS.indexOf(tab) + dir + TABS.length) % TABS.length]!
    listChanging.current = true
    setTab(next)
    filter.clear()
    setCodeFilter("all")
    // a selection would be invisible on the other tab — drop it
    setSelectedKeys(new Set())
  }

  const toggleSelected = (keys: string[]) =>
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      const remove = keys.every((key) => prev.has(key))
      for (const key of keys)
        if (remove) next.delete(key)
        else next.add(key)
      return next
    })

  const doOpen = (session: Session) => {
    savedState = { tab, cursor: liveCursor.current }
    pendingAction = {
      type: session.sessionId ? "resume" : "new",
      dir: session.dir,
      sessionId: session.sessionId,
    }
    exit()
  }

  useEffect(() => {
    setCursor(0)
  }, [tab])

  useInput(
    (input, key) => {
      // While typing, every key belongs to the term: the filter hook has it.
      if (filter.typing) return
      if (key.leftArrow) cycleTab(-1)
      if (key.rightArrow) cycleTab(1)
      if (key.tab) cycleTab(1)

      if (key.return) {
        const item = itemUnderCursor()
        if (!item) return
        if (item.kind === "new") {
          setMode("new")
          setNewName("")
        } else if (item.kind === "header") {
          doOpen(item.recentSession)
        } else if (item.kind === "session") {
          doOpen(item.session)
        }
      }
      if (input === " ") {
        const item = itemUnderCursor()
        if (item?.kind === "header" || item?.kind === "tag-header")
          listChanging.current = true
        if (item?.kind === "header") toggleExpand(item.dir)
        if (item?.kind === "tag-header") toggleExpandTag(item.label)
        if (item?.kind === "session") toggleSelected([sessionKey(item.session)])
      }
      if (input === "a" && !listChanging.current)
        toggleSelected(
          displayItems.flatMap((item) =>
            item.kind === "session" ? [sessionKey(item.session)] : [],
          ),
        )
      if (input === "d") {
        const item = itemUnderCursor()
        if (selected.length) confirmDelete(selected)
        else if (item?.kind === "session") confirmDelete([item.session])
        else if (item?.kind === "header")
          confirmDelete(
            sessions!.filter((s) => s.dir === item.dir),
            item.label,
          )
      }
      if (input === "r") {
        const item = itemUnderCursor()
        if (
          item?.kind === "session" &&
          (item.session.type === "chat" || item.session.sessionId)
        ) {
          setRenameValue(item.session.unread ? "" : item.session.label)
          openOn(item.session, "rename")
        }
      }
      if (input === "f") {
        const item = itemUnderCursor()
        const dir =
          item?.kind === "session" && item.session.type === "chat"
            ? item.session.dir
            : null
        if (dir) spawnSync(FOLDER_OPENER, [dir])
      }
      if (input === "m") {
        const item = itemUnderCursor()
        if (item?.kind === "session" && item.session.hasClaudeMd) {
          try {
            const content = readFileSync(
              join(item.session.dir, "CLAUDE.md"),
              "utf8",
            )
            setPreviewContent(content.split("\n"))
            setPreviewScroll(0)
            setMode("preview-claude-md")
          } catch {}
        }
      }
      if (input === "p") {
        const item = itemUnderCursor()
        if (item?.kind === "session" && item.session.type === "chat") {
          toggleSessionPin(item.session.dir)
          updateSessions((prev) =>
            prev.map((s) =>
              s.dir === item.session.dir ? { ...s, pinned: !s.pinned } : s,
            ),
          )
        }
      }
      if (input === "t") {
        const item = itemUnderCursor()
        if (item?.kind === "session" && item.session.type === "chat") {
          setTagValue(item.session.tag ?? "")
          openOn(item.session, "tag")
        }
      }
      if (input === "n" && tab === "code") {
        listChanging.current = true
        setCodeFilter((f) => (f === "all" ? "named" : "all"))
        setCursor(0)
      }
      if (input === "C") {
        setCleanItems(null)
        setNotice("")
        setMode("clean-confirm")
        findCleanItems().then(setCleanItems)
      }
      if (input === "M") {
        const item = itemUnderCursor()
        if (
          item?.kind === "session" &&
          item.session.type === "code" &&
          item.session.sessionId
        ) {
          setMoveSessionSel(item.session)
          setBrowseDir(dirname(item.session.dir))
          setMoveToDir(null)
          setMoveAnalysis(null)
          setWizCursor(0)
          setMode("move-dest")
        }
      }
    },
    { isActive: isListActive },
  )
  // `q` quits from the list; every other mode is a layer with its own esc
  // back to the list. At the list a kept filter is the last layer to peel,
  // and with none left esc does nothing — quitting has a key.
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

  const deleteDoomed = () => {
    const force = !!doomed?.force
    let kept: Session[] = []
    let notice = ""
    let canForce = false
    if (onlyDoomed) {
      const outcome = deleteSession(onlyDoomed, force)
      if (outcome !== "done") kept = [onlyDoomed]
      canForce = outcome === "live-recent"
      notice = canForce
        ? "recently active — press y again to delete anyway"
        : outcome === "live-marker"
          ? "not deleted: session is running — close it first"
          : "not deleted: some artifacts could not be removed"
    } else {
      // deleteSessions also sweeps project dirs the batch fully emptied —
      // a kept (live/failed) session keeps its dir and .claude.json entry
      const result = deleteSessions(doomedSessions, sessions!, force)
      kept = result.kept
      canForce = result.keptRecent > 0
      // only promise a force retry when it would actually free something
      notice =
        `${result.deleted.length} deleted, ${kept.length} kept (running or failed)` +
        (canForce && !force
          ? " — y again deletes recently-active ones too"
          : "")
    }
    const keptKeys = new Set(kept.map(sessionKey))
    updateSessions((current) =>
      current.filter((s) => {
        const key = sessionKey(s)
        return !doomed?.keys.has(key) || keptKeys.has(key)
      }),
    )
    const last = view.current.build(sessionsRef.current!).length - 1
    setCursor((c) => Math.max(0, Math.min(last, c - 1)))
    if (kept.length)
      setDoomed({ keys: keptKeys, label: doomed?.label, notice, force: canForce })
    else {
      setDoomed(null)
      setMode("list")
    }
  }

  useInput(
    (input, key) => {
      // Nothing is confirmed before the screen can say what it is.
      if (input === "y" && !onlyDoomed?.unread) deleteDoomed()
      if (input === "n" || key.escape) {
        setDoomed(null)
        setMode("list")
      }
    },
    { isActive: mode === "confirm-delete" },
  )

  useInput(
    (_, key) => {
      if (key.escape) setMode("list")
    },
    { isActive: mode === "new" || mode === "rename" || mode === "tag" },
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
    if (!moveSessionSel?.sessionId) return
    setMoveToDir(toDir)
    setMoveAnalysis(null)
    setMode("move-confirm")
    const analysis = ++analysisCount.current
    void analyzeSessionMove(moveSessionSel.sessionId, moveSessionSel.dir).then(
      (result) => {
        if (analysis === analysisCount.current) setMoveAnalysis(result)
      },
    )
  }

  useInput(
    (_, key) => {
      const hasParent = dirname(browseDir) !== browseDir
      const parentOffset = hasParent ? 1 : 0
      const length = parentOffset + destBrowseFolders.length + 2
      if (key.upArrow) setWizCursor((c) => Math.max(0, c - 1))
      if (key.downArrow) setWizCursor((c) => Math.min(length - 1, c + 1))
      if (key.escape) setMode("list")
      if (key.leftArrow && hasParent) {
        setBrowseDir(dirname(browseDir))
        setWizCursor(0)
        return
      }
      if (key.rightArrow) {
        const folder = destBrowseFolders[wizCursor - parentOffset]
        if (wizCursor >= parentOffset && folder) {
          setBrowseDir(folder)
          setWizCursor(0)
        }
        return
      }
      if (key.return) {
        if (hasParent && wizCursor === 0) {
          setBrowseDir(dirname(browseDir))
          setWizCursor(0)
          return
        }
        const folderIdx = wizCursor - parentOffset
        if (folderIdx < destBrowseFolders.length) {
          const dir = destBrowseFolders[folderIdx]
          if (dir) goToMoveConfirm(dir)
        } else {
          setMoveDestKind(
            folderIdx === destBrowseFolders.length ? "new-subfolder" : "other",
          )
          setMoveDestInput("")
          setMode("move-dest-input")
        }
      }
    },
    { isActive: mode === "move-dest" },
  )

  useInput(
    (_, key) => {
      if (key.escape) setMode("move-dest")
    },
    { isActive: mode === "move-dest-input" },
  )

  useInput(
    (input, key) => {
      if (input === "n" || key.escape) setMode("move-dest")
      // The screen must first say what moves, and what the move leaves behind.
      if (moveTarget?.unread || !moveAnalysis) return
      if (input === "y" && moveSessionSel?.sessionId && moveToDir) {
        const result = moveSession(
          moveSessionSel.sessionId,
          moveSessionSel.dir,
          moveToDir,
        )
        setMoveResult(result)
        if (result.ok) void reload()
        setMode("move-done")
      }
    },
    { isActive: mode === "move-confirm" },
  )

  useInput(
    (_, key) => {
      if (key.return || key.escape) {
        setMoveResult(null)
        setMoveSessionSel(null)
        setMoveToDir(null)
        setMoveAnalysis(null)
        setWizCursor(0)
        setCursor(0)
        setMode("list")
      }
    },
    { isActive: mode === "move-done" },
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
          <Text color={SEL_COLOR}>✻</Text>
          <Text dimColor>{LOADING_MESSAGES[loadingIndex]}</Text>
        </Box>
      )

    if (mode === "new")
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold>New chat</Text>
          <Box marginTop={1} gap={1}>
            <Text color="cyan">›</Text>
            <TextInput
              value={newName}
              onChange={setNewName}
              onSubmit={(val) => {
                if (!val.trim()) {
                  setMode("list")
                  return
                }
                const dir = join(CHATS_DIR, randomUUID())
                saveSessionLabel(dir, val.trim())
                savedState = { tab, cursor }
                pendingAction = { type: "new", dir, name: val.trim() }
                exit()
              }}
            />
          </Box>
          <Box marginTop={1}>
            <Hint pairs={[["esc", "cancel"]]} />
          </Box>
        </Box>
      )

    if (mode === "rename") {
      const session = target
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold>Rename</Text>
          {session && <Text dimColor>{session.path}</Text>}
          <Box marginTop={1} gap={1}>
            <Text color="cyan">›</Text>
            <TextInput
              value={renameValue}
              onChange={setRenameValue}
              onSubmit={(val) => {
                if (!val.trim() || !session) {
                  setMode("list")
                  return
                }
                const key =
                  session.type === "chat" ? session.dir : session.sessionId
                if (!key) {
                  setMode("list")
                  return
                }
                saveSessionLabel(key, val.trim())
                // A chosen name stands alone, as it does after a reload.
                updateSessions((prev) =>
                  prev.map((s) =>
                    (
                      session.type === "chat"
                        ? s.dir === session.dir
                        : s.sessionId === session.sessionId
                    )
                      ? {
                          ...s,
                          label: val.trim(),
                          title: undefined,
                          prompt: undefined,
                          unread: undefined,
                        }
                      : s,
                  ),
                )
                setMode("list")
              }}
            />
          </Box>
          <Box marginTop={1}>
            <Text dimColor>enter to save · esc to cancel</Text>
          </Box>
        </Box>
      )
    }

    if (mode === "tag") {
      const session = target
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text bold>Tag</Text>
          {session && <Text dimColor>{session.label}</Text>}
          <Box marginTop={1} gap={1}>
            <Text color="cyan">›</Text>
            <TextInput
              value={tagValue}
              onChange={setTagValue}
              onSubmit={(val) => {
                if (!session) {
                  setMode("list")
                  return
                }
                saveSessionTag(session.dir, val)
                updateSessions((prev) =>
                  prev.map((s) =>
                    s.dir === session.dir
                      ? { ...s, tag: val.trim() || undefined }
                      : s,
                  ),
                )
                setMode("list")
              }}
            />
          </Box>
          <Box marginTop={1}>
            <Text dimColor>
              enter to save · empty to remove · esc to cancel
            </Text>
          </Box>
        </Box>
      )
    }

    if (mode === "confirm-delete" && doomed)
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text wrap="truncate-end">
            {onlyDoomed ? "Remove " : "Delete "}
            <Text color="red" bold>
              {onlyDoomed
                ? onlyDoomed.unread
                  ? "reading…"
                  : onlyDoomed.label
                : doomedSessions.length}
            </Text>
            {!onlyDoomed &&
              (doomedSessions.length === 1 ? " session" : " sessions")}
            {doomed.label && ` for ${doomed.label}`}?
          </Text>
          {onlyDoomed ? (
            <Text dimColor>{onlyDoomed.path}</Text>
          ) : (
            <Text dimColor>
              {doomedSessions.every((s) => s.type === "code")
                ? "session history only — project folders are untouched"
                : "chat folders are removed — code project folders are untouched"}
            </Text>
          )}
          {discovery && (
            <Text dimColor>
              {discovery.artifacts.length} artifacts (
              {formatBytes(discovery.totalBytes)})
              {discovery.historyLines > 0 &&
                ` · ${discovery.historyLines} prompt history lines`}
              {discovery.usageDbRows > 0 &&
                ` · ${discovery.usageDbRows} usage rows`}
            </Text>
          )}
          {doomed.notice ? (
            <Text color="red">{doomed.notice}</Text>
          ) : (
            discovery?.liveKind && (
              <Text color={discovery.liveKind === "marker" ? "red" : "yellow"}>
                {discovery.liveKind === "marker"
                  ? "session is running — close it first"
                  : "recently active — may still be open"}
              </Text>
            )
          )}
          {!onlyDoomed && (
            <Box flexDirection="column" marginTop={1}>
              {doomedVisible.map((s) => (
                <Box key={sessionKey(s)} gap={1}>
                  <Text color="gray">·</Text>
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text dimColor wrap="truncate-end">
                      {s.unread ? "reading…" : s.label}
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
            <Hint
              pairs={[
                ["y", "confirm"],
                ["n / esc", "cancel"],
              ]}
            />
          </Box>
        </Box>
      )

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

    const moveHeader = (subtitle?: string) => (
      <>
        <Text bold>
          Move session <Text dimColor>· choose destination</Text>
        </Text>
        {subtitle && (
          <Text dimColor wrap="truncate-end">
            {subtitle}
          </Text>
        )}
      </>
    )

    if (mode === "move-dest") {
      const hasParent = dirname(browseDir) !== browseDir
      const sessionDirs = new Set(moveFolders)
      const rows = [
        ...(hasParent ? [{ kind: "up" as const }] : []),
        ...destBrowseFolders.map((dir) => ({ kind: "folder" as const, dir })),
        { kind: "new" as const },
        { kind: "other" as const },
      ]
      const { start, items } = windowed(rows, wizCursor, listHeight)
      return (
        <Box flexDirection="column" paddingX={2}>
          {moveHeader(moveLabel)}
          <Text dimColor>in {browseDir.replace(HOME, "~")}</Text>
          <Box flexDirection="column" marginTop={1}>
            {items.map((row, vi) => {
              const i = start + vi
              const sel = i === wizCursor
              const isSpecial = row.kind === "new" || row.kind === "other"
              const label =
                row.kind === "up"
                  ? "../"
                  : row.kind === "folder"
                    ? `${kebabLabel(row.dir)}/`
                    : row.kind === "new"
                      ? "+ New subfolder here…"
                      : "+ Other path…"
              const hasSessions =
                row.kind === "folder" && sessionDirs.has(row.dir)
              return (
                <Box key={i} gap={1}>
                  <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                  <Box flexGrow={1} flexShrink={1} minWidth={0}>
                    <Text
                      color={
                        sel
                          ? SEL_COLOR
                          : isSpecial
                            ? "cyan"
                            : row.kind === "up"
                              ? "gray"
                              : "white"
                      }
                      wrap="truncate-end"
                    >
                      {label}
                    </Text>
                  </Box>
                  {hasSessions && <Text dimColor>sessions</Text>}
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

    if (mode === "move-dest-input") {
      const isSub = moveDestKind === "new-subfolder"
      return (
        <Box flexDirection="column" paddingX={2}>
          {moveHeader()}
          <Text dimColor>
            {isSub
              ? `New subfolder of ${browseDir.replace(HOME, "~")} (kebab-case)`
              : "Destination path (absolute, ~ allowed)"}
          </Text>
          <Box marginTop={1} gap={1}>
            <Text color="cyan">›</Text>
            <TextInput
              value={moveDestInput}
              onChange={setMoveDestInput}
              onSubmit={(val) => {
                const trimmed = val.trim()
                if (!trimmed) {
                  setMode("move-dest")
                  return
                }
                if (isSub) {
                  const slug = slugify(trimmed)
                  if (!slug) {
                    setMode("move-dest")
                    return
                  }
                  goToMoveConfirm(join(browseDir, slug))
                } else {
                  const toDir = trimmed.replace(/^~(?=$|\/)/, HOME)
                  if (!isAbsolute(toDir)) {
                    setMode("move-dest")
                    return
                  }
                  goToMoveConfirm(toDir)
                }
              }}
            />
          </Box>
          <Box marginTop={1}>
            <Text dimColor>enter to continue · esc to go back</Text>
          </Box>
        </Box>
      )
    }

    if (mode === "move-confirm" && moveSessionSel && moveToDir) {
      const refs = moveAnalysis?.embeddedRefs ?? 0
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text>
            Move{" "}
            <Text color={SEL_COLOR} bold>
              {moveLabel}
            </Text>
            ?
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>from {moveSessionSel.dir.replace(HOME, "~")}</Text>
            <Text dimColor>to {moveToDir.replace(HOME, "~")}</Text>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>
              rewrites cwd on {moveAnalysis?.lineCount ?? "…"} lines · updates{" "}
              {CLAUDE_JSON.replace(HOME, "~")}
            </Text>
            {refs > 0 && (
              <Text color="yellow">
                ⚠ {refs} embedded path reference{refs === 1 ? "" : "s"} to the
                old folder won't be rewritten
              </Text>
            )}
          </Box>
          <Box marginTop={1}>
            <Hint
              pairs={[
                ["y", "move"],
                ["n / esc", "back"],
              ]}
            />
          </Box>
        </Box>
      )
    }

    if (mode === "move-done")
      return (
        <Box flexDirection="column" paddingX={2}>
          {moveResult?.ok ? (
            <>
              <Text color="green">✓ moved</Text>
              <Text dimColor>now under {moveToDir?.replace(HOME, "~")}</Text>
              <Text dimColor>resume it from the Code list</Text>
            </>
          ) : (
            <>
              <Text color="red">✗ move failed</Text>
              <Text dimColor>{moveResult?.error ?? "unknown error"}</Text>
            </>
          )}
          <Box marginTop={1}>
            <Hint pairs={[["enter / esc", "back"]]} />
          </Box>
        </Box>
      )

    if (mode === "clean-confirm")
      return (
        <CleanConfirm
          items={cleanItems}
          height={Math.max(1, rows - HEADER_ROWS - CLEAN_CHROME_ROWS)}
          onConfirm={async (selected) => {
            setMode("list")
            const { failed } = await runClean(selected, findCleanItems)
            if (failed) setNotice(failedNotice(failed))
            void reload()
          }}
          onCancel={() => setMode("list")}
        />
      )

    return (
      <>
        {tab === "schedule" && displayItems.length === 0 && (
          <Box paddingX={2} gap={1}>
            <Text color="blue">i</Text>
            <Text>no scheduled tasks yet</Text>
          </Box>
        )}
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
          if (item.kind === "header") {
            return (
              <Box key={`h-${item.dir}`} paddingLeft={2} gap={1}>
                <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                <Text color="gray">{item.expanded ? "-" : "+"}</Text>
                <Text color={sel ? SEL_COLOR : "green"}>{ICON_CODE}</Text>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text
                    color={sel ? SEL_COLOR : "white"}
                    bold
                    wrap="truncate-end"
                  >
                    {item.label}
                    {item.count > 1 && (
                      <Text
                        color={sel ? SEL_COLOR : "gray"}
                      >{` (${item.count})`}</Text>
                    )}
                  </Text>
                </Box>
                {!item.expanded && (
                  <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
                    <Text dimColor>{item.recentSession.ago}</Text>
                  </Box>
                )}
              </Box>
            )
          }
          if (item.kind === "tag-header") {
            return (
              <Box key={`tag-${item.label}`} paddingLeft={2} gap={1}>
                <Text color={sel ? "green" : "gray"}>{sel ? "›" : " "}</Text>
                <Text color="gray">{item.expanded ? "-" : "+"}</Text>
                <Text color={sel ? SEL_COLOR : "blue"}>#</Text>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text
                    color={sel ? SEL_COLOR : "white"}
                    bold
                    wrap="truncate-end"
                  >
                    {item.label}
                    {item.count > 1 && (
                      <Text
                        color={sel ? SEL_COLOR : "gray"}
                      >{` (${item.count})`}</Text>
                    )}
                  </Text>
                </Box>
              </Box>
            )
          }
          const s = item.session
          const indent = tab === "code" ? 6 : !s.pinned && s.tag ? 4 : 2
          const picked = selectedKeys.has(sessionKey(s))
          // keep the selection visible under the cursor via colour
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
                    ...contextHints(displayItems[cursor], selected.length),
                    ...(tab === "code"
                      ? ([["n", codeFilter === "named" ? "all" : "named"]] as [
                          string,
                          string,
                        ][])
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
        {TABS.map((t) => (
          <Box key={t} gap={1}>
            <Text color={tab === t ? SEL_COLOR : "gray"}>{TAB_ICON[t]}</Text>
            <Text
              color={tab === t ? SEL_COLOR : "gray"}
              bold={tab === t}
              underline={tab === t}
            >
              {TAB_LABEL[t]}
            </Text>
          </Box>
        ))}
      </Box>
      <Box paddingX={2} marginBottom={1} gap={1}>
        {filter.active ? (
          <FilterBar
            term={filter.term}
            typing={filter.typing}
            matches={displayItems.filter((i) => i.kind !== "new").length}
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
        {notice && <Text color="red">{notice}</Text>}
      </Box>
      {renderContent()}
    </Box>
  )
}

mkdirSync(CHATS_DIR, { recursive: true })

const runBanner = async () => {
  const cols = process.stdout.columns ?? 80

  const O = "\x1b[38;5;208m"
  const G = "\x1b[90m"
  const D = "\x1b[2m"
  const R = "\x1b[0m"

  const c = (text: string, vis: number) => {
    const pad = Math.max(0, Math.floor((cols - vis) / 2))
    return " ".repeat(pad) + text
  }

  const sparkle = (bright: boolean) => [
    "",
    c(bright ? `${G}· ${O}✦${G} ·${R}` : `${G}· ✦ ·${R}`, 5),
    c(bright ? `${O}✦ · ✻ · ✦${R}` : `${G}✦ · ${O}✻${G} · ✦${R}`, 9),
    c(bright ? `${G}· ${O}✦${G} ·${R}` : `${G}· ✦ ·${R}`, 5),
    "",
    c(`${O}claude sessions${R}`, 15),
  ]

  const txt = (bright: boolean) =>
    c(bright ? `${O}claude sessions${R}` : `${D}claude sessions${R}`, 15)

  const frames: Array<[string[], number]> = [
    [["", "", "", "", "", txt(false)], 60],
    [["", "", c(`${D}·${R}`, 1), "", "", txt(false)], 50],
    [["", "", c(`${D}${O}✻${R}`, 1), "", "", txt(false)], 50],
    [
      [
        "",
        c(`${G}· · ·${R}`, 5),
        c(`${G}· ✻ ·${R}`, 5),
        c(`${G}· · ·${R}`, 5),
        "",
        txt(false),
      ],
      40,
    ],
    [
      [
        "",
        c(`${G}✦ · ✦${R}`, 5),
        c(`${G}· ${O}✻${G} ·${R}`, 5),
        c(`${G}✦ · ✦${R}`, 5),
        "",
        txt(false),
      ],
      40,
    ],
    [
      [
        "",
        c(`${G}· ${O}✦${G} ·${R}`, 5),
        c(`${O}✦ · ✻ · ✦${R}`, 9),
        c(`${G}· ${O}✦${G} ·${R}`, 5),
        "",
        txt(false),
      ],
      40,
    ],
    [
      [
        "",
        c(`${G}· ${O}✦${G} ·${R}`, 5),
        c(`${O}✦ · ✻ · ✦${R}`, 9),
        c(`${G}· ${O}✦${G} ·${R}`, 5),
        "",
        txt(true),
      ],
      60,
    ],
    [sparkle(true), 90],
    [sparkle(false), 80],
    [sparkle(true), 80],
    [sparkle(false), 100],
    [
      [
        "",
        "",
        c(`${G}· ${O}✻${G} ·${R}`, 5),
        "",
        "",
        c(`${O}claude sessions${R}`, 15),
      ],
      80,
    ],
    [["", "", c(`${O}✻${R}`, 1), "", "", c(`${O}claude sessions${R}`, 15)], 80],
    [
      ["", "", c(`${O}✻${R}`, 1), "", "", c(`${O}claude sessions${R}`, 15)],
      100,
    ],
  ]

  for (const [lines, ms] of frames) {
    process.stdout.write("\x1b[H\x1b[J" + lines.join("\n"))
    await sleep(ms)
  }

  process.stdout.write("\x1b[H\x1b[J")
}

if (process.argv[2] === "clean") {
  const { waitUntilExit } = render(<CleanApp />, { exitOnCtrlC: true })
  await waitUntilExit()
} else if (process.argv.includes("--mock")) {
  const now = Date.now() / 1000
  const ago = (s: number) => now - s
  const mockSessions: Session[] = [
    // ~/Projects/todo-app — the eternal side project
    {
      dir: "/Users/hal/Projects/todo-app",
      label: "todo-app — add dark mode before I write a single feature",
      title: "todo-app",
      prompt: "add dark mode before I write a single feature",
      path: "~/Projects/todo-app",
      type: "code",
      mtime: ago(3600 * 12),
      ago: "12h",
      claudeProjectDir: "",
      sessionId: "mock-0002-0000-0000-000000000001",
      projectLabel: "todo-app",
    },
    {
      dir: "/Users/hal/Projects/todo-app",
      label: "rewrite in Go because why not",
      path: "~/Projects/todo-app",
      type: "code",
      mtime: ago(3600 * 24 * 2),
      ago: "2d",
      claudeProjectDir: "",
      sessionId: "mock-0002-0000-0000-000000000002",
      projectLabel: "todo-app",
    },
    // ~/Projects/robot-butler — smart home chaos
    {
      dir: "/Users/hal/Projects/robot-butler",
      label:
        "robot-butler — make my coffee maker send me passive-aggressive slack messages",
      title: "robot-butler",
      prompt: "make my coffee maker send me passive-aggressive slack messages",
      path: "~/Projects/robot-butler",
      type: "code",
      mtime: ago(3600 * 36),
      ago: "yesterday",
      claudeProjectDir: "",
      sessionId: "mock-0003-0000-0000-000000000001",
      projectLabel: "robot-butler",
    },
    // ~/Projects/ai-girlfriend-for-my-terminal — don't ask
    {
      dir: "/Users/hal/Projects/cursed",
      label: "is it ethical to use AI to write my apology emails",
      path: "~/Projects/cursed",
      type: "code",
      mtime: ago(86400 * 3),
      ago: "3d",
      claudeProjectDir: "",
      sessionId: "mock-0004-0000-0000-000000000001",
      projectLabel: "cursed",
    },
    {
      dir: "/Users/hal/Projects/cursed",
      label: "blockchain-but-useful — find one use case, any use case",
      title: "blockchain-but-useful",
      prompt: "find one use case, any use case",
      path: "~/Projects/cursed",
      type: "code",
      mtime: ago(86400 * 4),
      ago: "4d",
      claudeProjectDir: "",
      sessionId: "mock-0004-0000-0000-000000000002",
      projectLabel: "cursed",
    },
  ]
  sessionPreload = Promise.resolve(mockSessions)
  process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l")
  const { waitUntilExit } = render(<App />, { exitOnCtrlC: true })
  await waitUntilExit()
  process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h")
} else {
  let firstLaunch = true
  while (true) {
    process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l")
    pendingAction = null

    if (firstLaunch && !process.argv.includes("--no-banner")) {
      sessionPreload = loadSessions()
      void sessionPreload.then((loaded) => {
        for (const { unread } of loaded) if (unread) void requestMeta(unread)
      })
      await runBanner()
      firstLaunch = false
    }

    const { waitUntilExit } = render(<App />, { exitOnCtrlC: true })
    await waitUntilExit()

    process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h")

    if (!pendingAction) break

    const { type, dir, sessionId, name } = pendingAction
    const isNewFolder = !existsSync(dir)
    mkdirSync(dir, { recursive: true })
    if (type === "new" && name) {
      const claudeMdPath = join(dir, "CLAUDE.md")
      if (!existsSync(claudeMdPath)) writeFileSync(claudeMdPath, `# ${name}\n`)
    }
    process.chdir(dir)
    const args =
      type === "resume" && sessionId
        ? ["--resume", sessionId]
        : name
          ? ["--name", name]
          : []
    spawnSync("claude", args, { stdio: "inherit" })

    // Only a folder made for this chat is taken back when nothing was said.
    if (type === "new" && isNewFolder) {
      const claudeProjectDir = join(CLAUDE_PROJECTS, toProjectDirName(dir))
      const hasConversation = await hasPrompt(claudeProjectDir)
      if (!hasConversation) {
        try {
          trashPath(dir)
        } catch {}
        removeSessionLabel(dir)
      }
    }
  }
}

// Titles may still be loading; nothing is left to wait for.
process.exit()
