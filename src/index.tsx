#!/usr/bin/env node
import React, { useState, useEffect, useMemo, useRef } from "react"
import { render, Box, Text, useInput, useApp, useStdout } from "ink"
import TextInput from "ink-text-input"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "fs"
import { join, dirname, isAbsolute } from "path"
import { spawnSync } from "child_process"
import {
  discoverSession,
  formatBytes,
  trashPath,
  type Discovery,
} from "./complete-delete"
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
  readFirstPrompt,
  removeSessionLabel,
  saveSessionLabel,
  saveSessionTag,
  sessionKey,
  slugify,
  toProjectDirName,
  toggleSessionPin,
  type CleanItem,
  type Session,
} from "./sessions"
import { randomUUID } from "crypto"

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
): [string, string][] => {
  const nav: [string, string][] = [
    ["↑↓", "nav"],
    ["←→", "tab"],
  ]
  // with a selection, d always acts on it — whatever row the cursor is on
  const del: [string, string][] = selectedCount
    ? [
        ["d", `delete ${selectedCount}`],
        ["esc", "clear"],
      ]
    : []
  if (item?.kind === "new")
    return [...nav, ["enter", "new chat"], ...del, ["/", "search"], ["q", "quit"]]
  if (item?.kind === "header")
    return [
      ...nav,
      ["enter", "open"],
      ["space", item.expanded ? "collapse" : "expand"],
      ...(selectedCount ? del : [["d", "delete all"] as [string, string]]),
      ["q", "quit"],
    ]
  if (item?.kind === "tag-header")
    return [
      ...nav,
      ["space", item.expanded ? "collapse" : "expand"],
      ...del,
      ["q", "quit"],
    ]
  if (item?.kind === "session") {
    const s = item.session
    const pairs: [string, string][] = [
      ...nav,
      ["enter", "open"],
      ["space", "select"],
      ["a", "select all"],
      ...(selectedCount ? del : [["d", "delete"] as [string, string]]),
    ]
    if (s.type === "chat") {
      pairs.push(["p", s.pinned ? "unpin" : "pin"])
      pairs.push(["t", "tag"])
    } else if (s.sessionId) {
      pairs.push(["r", "rename"])
      pairs.push(["M", "move"])
    }
    if (s.hasClaudeMd) pairs.push(["m", "md"])
    pairs.push(["q", "quit"])
    return pairs
  }
  return [...nav, ...del, ["/", "search"], ["q", "quit"]]
}

const Hint = ({ pairs }: { pairs: [string, string][] }) => (
  <Box gap={2}>
    {pairs.map(([key, desc]) => (
      <Box key={key} gap={1}>
        <Text color="white">{key}</Text>
        <Text dimColor>{desc}</Text>
      </Box>
    ))}
  </Box>
)

const CleanConfirm = ({
  items,
  onConfirm,
  onCancel,
}: {
  items: CleanItem[] | null
  onConfirm: (selected: CleanItem[]) => void
  onCancel: () => void
}) => {
  const groups = items
    ? [...new Map(items.map((item) => [item.reason, item.reason])).keys()]
    : []

  const [cursor, setCursor] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (groups.length) setSelected(new Set(groups))
  }, [items])

  useInput(
    (input, key) => {
      if (!items) return
      if (key.upArrow) setCursor((c) => Math.max(0, c - 1))
      if (key.downArrow) setCursor((c) => Math.min(groups.length - 1, c + 1))
      if (input === " ")
        setSelected((s) => {
          const next = new Set(s)
          const reason = groups[cursor]
          if (next.has(reason)) next.delete(reason)
          else next.add(reason)
          return next
        })
      if (input === "a")
        setSelected((s) =>
          s.size === groups.length ? new Set() : new Set(groups),
        )
      if (input === "y")
        onConfirm(items.filter((item) => selected.has(item.reason)))
      if (input === "n" || key.escape) onCancel()
    },
    { isActive: !!items },
  )

  if (!items) return <Text dimColor> scanning…</Text>

  if (!items.length)
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Text color="green"> nothing to clean</Text>
        <Box marginTop={1}>
          <Hint pairs={[["esc", "back"]]} />
        </Box>
      </Box>
    )

  const REASON_COLOR: Record<string, string> = {
    "ghost (directory deleted)": "red",
    "no history": "yellow",
    "orphaned history": "magenta",
    "duplicate project entry": "cyan",
  }

  const countByReason = items.reduce<Record<string, number>>((acc, item) => {
    acc[item.reason] = (acc[item.reason] ?? 0) + 1
    return acc
  }, {})

  const itemsByReason = items.reduce<Record<string, CleanItem[]>>(
    (acc, item) => {
      ;(acc[item.reason] ??= []).push(item)
      return acc
    },
    {},
  )

  return (
    <Box flexDirection="column" paddingX={2} paddingY={1}>
      <Text bold>Clean up</Text>
      <Box flexDirection="column" marginTop={1}>
        {groups.map((reason, i) => {
          const sel = i === cursor
          const checked = selected.has(reason)
          const color = REASON_COLOR[reason] ?? "white"
          return (
            <Box key={reason} flexDirection="column" marginTop={i > 0 ? 1 : 0}>
              <Box gap={2}>
                <Text color={sel ? "cyan" : "gray"}>{sel ? "›" : " "}</Text>
                <Text color={checked ? color : "gray"}>
                  {checked ? "[x]" : "[ ]"}
                </Text>
                <Text color={checked ? color : "gray"} bold={checked}>
                  {reason}
                </Text>
                <Text color={checked ? color : "gray"} dimColor>
                  {countByReason[reason]}
                </Text>
              </Box>
              {itemsByReason[reason].map((item) => (
                <Box key={item.label} paddingLeft={6} gap={1}>
                  <Text color={checked ? color : "gray"} dimColor>
                    │
                  </Text>
                  <Text color={checked ? "white" : "gray"} dimColor={!checked}>
                    {item.label}
                  </Text>
                </Box>
              ))}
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
            ["y", "confirm"],
            ["n / esc", "cancel"],
          ]}
        />
      </Box>
    </Box>
  )
}

const CleanApp = () => {
  const { exit } = useApp()
  const [items, setItems] = useState<CleanItem[] | null>(null)
  const [done, setDone] = useState(false)

  useEffect(() => {
    findCleanItems().then(setItems)
  }, [])

  if (done) return <Text color="green"> done</Text>

  return (
    <CleanConfirm
      items={items}
      onConfirm={(selected) => {
        for (const item of selected)
          try {
            item.execute()
          } catch {}
        setDone(true)
        setTimeout(exit, 300)
      }}
      onCancel={exit}
    />
  )
}

const App = () => {
  const { exit } = useApp()
  const { stdout } = useStdout()
  const [sessions, setSessions] = useState<Session[] | null>(null)
  const [loadingIndex, setLoadingIndex] = useState(0)
  const [tab, setTab] = useState<Tab>(savedState.tab)
  const [cursor, setCursor] = useState(savedState.cursor)
  const [mode, setMode] = useState<
    | "list"
    | "search"
    | "new"
    | "rename"
    | "tag"
    | "confirm-delete"
    | "confirm-delete-many"
    | "clean-confirm"
    | "preview-claude-md"
    | "move-dest"
    | "move-dest-input"
    | "move-confirm"
    | "move-done"
  >("list")
  const [newName, setNewName] = useState("")
  const [renameValue, setRenameValue] = useState("")
  const [search, setSearch] = useState("")
  const [cleanItems, setCleanItems] = useState<CleanItem[] | null>(null)
  // one dialog for both flavours of batch delete: a project group (label
  // set, via d on its header) or an ad-hoc multi-selection (no label)
  const [deleteMany, setDeleteMany] = useState<{
    label?: string
    sessions: Session[]
  } | null>(null)
  // captured when the dialog opens — a list reload resolving mid-dialog
  // must not shift which session y acts on
  const [deleteOne, setDeleteOne] = useState<Session | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set())
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)
  // armed by a "recently active" refusal — the next y force-deletes.
  // force never bypasses a live PID marker, only the mtime heuristic.
  const [forceArmed, setForceArmed] = useState(false)
  // discovery walks the disk — cache it per session so the confirm dialog
  // doesn't rescan on every repaint
  const discCache = useRef<{ id: string; disc: Discovery | null } | null>(null)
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
  const [moveAnalysis, setMoveAnalysis] = useState<{
    lineCount: number
    embeddedRefs: number
  } | null>(null)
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

  useEffect(() => {
    const p = sessionPreload ?? loadSessions()
    sessionPreload = null
    p.then(setSessions)
  }, [])

  useEffect(() => {
    if (sessions) return
    const id = setInterval(
      () => setLoadingIndex((i) => (i + 1) % LOADING_MESSAGES.length),
      600,
    )
    return () => clearInterval(id)
  }, [sessions])

  const CHROME_ROWS = 10
  const listHeight = Math.max(1, (stdout.rows ?? 24) - CHROME_ROWS)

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

  const moveCursor = (dir: 1 | -1) =>
    setCursor((c) => Math.max(0, Math.min(displayItems.length - 1, c + dir)))

  // reload from disk and drop selection keys whose session no longer
  // exists (moved away, cleaned up) — else the badge over-counts and d
  // targets phantoms
  const reloadSessions = () =>
    loadSessions().then((next) => {
      setSessions(next)
      setSelectedKeys((prev) => {
        const live = new Set(next.map(sessionKey))
        const pruned = new Set([...prev].filter((k) => live.has(k)))
        return pruned.size === prev.size ? prev : pruned
      })
    })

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
    setTab(next)
    setSearch("")
    setCodeFilter("all")
    // a selection would be invisible on the other tab — drop it
    setSelectedKeys(new Set())
  }

  const toggleSelect = (key: string) =>
    setSelectedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const doOpen = (session: Session) => {
    savedState = { tab, cursor }
    const isChat = session.type === "chat"
    pendingAction = {
      type: isChat
        ? session.claudeProjectDir
          ? "open"
          : "new"
        : session.sessionId
          ? "resume"
          : session.claudeProjectDir
            ? "open"
            : "new",
      dir: session.dir,
      sessionId: !isChat ? session.sessionId : undefined,
    }
    exit()
  }

  useEffect(() => {
    setCursor(0)
  }, [tab])

  useInput(
    (input, key) => {
      if (key.upArrow) moveCursor(-1)
      if (key.downArrow) moveCursor(1)
      if (key.leftArrow) cycleTab(-1)
      if (key.rightArrow) cycleTab(1)
      if (key.tab) cycleTab(1)
      if (input === "/") {
        setMode("search")
        setSearch("")
        setCursor(0)
      }

      if (key.return) {
        const item = displayItems[cursor]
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
        const item = displayItems[cursor]
        if (item?.kind === "header") toggleExpand(item.dir)
        if (item?.kind === "tag-header") toggleExpandTag(item.label)
        if (item?.kind === "session") toggleSelect(sessionKey(item.session))
      }
      if (input === "a") {
        // toggle every session row currently in view (search/filter applied)
        const keys = displayItems.flatMap((i) =>
          i.kind === "session" ? [sessionKey(i.session)] : [],
        )
        if (keys.length)
          setSelectedKeys((prev) => {
            const next = new Set(prev)
            const allSelected = keys.every((k) => prev.has(k))
            for (const k of keys)
              if (allSelected) next.delete(k)
              else next.add(k)
            return next
          })
      }
      if (input === "d") {
        setForceArmed(false)
        // never reuse discovery from a previous dialog — liveness changes
        discCache.current = null
        const item = displayItems[cursor]
        const targets = selectedKeys.size
          ? sessions!.filter((s) => selectedKeys.has(sessionKey(s)))
          : []
        // every selected key gone stale (externally deleted) — drop the
        // phantom selection instead of leaving d dead
        if (selectedKeys.size && !targets.length) setSelectedKeys(new Set())
        if (targets.length) {
          setDeleteMany({ sessions: targets })
          setMode("confirm-delete-many")
        } else if (item?.kind === "session") {
          setDeleteOne(item.session)
          setMode("confirm-delete")
        } else if (item?.kind === "header") {
          setDeleteMany({
            label: item.label,
            sessions: sessions!.filter((s) => s.dir === item.dir),
          })
          setMode("confirm-delete-many")
        }
      }
      if (input === "r") {
        const item = displayItems[cursor]
        if (
          item?.kind === "session" &&
          (item.session.type === "chat" || item.session.sessionId)
        ) {
          setRenameValue(item.session.label)
          setMode("rename")
        }
      }
      if (input === "f") {
        const item = displayItems[cursor]
        const dir =
          item?.kind === "session" && item.session.type === "chat"
            ? item.session.dir
            : null
        if (dir) {
          const opener =
            process.platform === "win32"
              ? "explorer"
              : process.platform === "darwin"
                ? "open"
                : "xdg-open"
          spawnSync(opener, [dir])
        }
      }
      if (input === "m") {
        const item = displayItems[cursor]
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
        const item = displayItems[cursor]
        if (item?.kind === "session" && item.session.type === "chat") {
          toggleSessionPin(item.session.dir)
          setSessions((prev) =>
            prev
              ? prev.map((s) =>
                  s.dir === item.session.dir ? { ...s, pinned: !s.pinned } : s,
                )
              : prev,
          )
        }
      }
      if (input === "t") {
        const item = displayItems[cursor]
        if (item?.kind === "session" && item.session.type === "chat") {
          setTagValue(item.session.tag ?? "")
          setMode("tag")
        }
      }
      if (input === "n" && tab === "code") {
        setCodeFilter((f) => (f === "all" ? "named" : "all"))
        setCursor(0)
      }
      if (input === "C") {
        setCleanItems(null)
        setMode("clean-confirm")
        findCleanItems().then(setCleanItems)
      }
      if (input === "M") {
        const item = displayItems[cursor]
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
      if (input === "q") exit()
      if (key.escape) {
        if (selectedKeys.size) setSelectedKeys(new Set())
        else exit()
      }
    },
    { isActive: mode === "list" && !!sessions },
  )

  useInput(
    (input, key) => {
      if (key.upArrow) moveCursor(-1)
      if (key.downArrow) moveCursor(1)
      if (key.return) {
        const item = displayItems[cursor]
        if (!item) return
        if (item.kind === "new") {
          setSearch("")
          setMode("new")
          setNewName("")
        } else if (item.kind === "session") {
          doOpen(item.session)
        }
      }
      if (key.tab) {
        // commit the filter and go back to list mode, where selection keys
        // (space / a / d) work on the filtered rows
        setMode("list")
      }
      if (key.escape) {
        setSearch("")
        setMode("list")
        setCursor(0)
      }
    },
    { isActive: mode === "search" && !!sessions },
  )

  useInput(
    (input, key) => {
      if (input === "y") {
        const target = deleteOne
        if (!target) {
          setMode("list")
          return
        }
        const outcome = deleteSession(target, forceArmed)
        if (outcome === "done") {
          setSessions((s) =>
            s!.filter(
              (x) =>
                !(x.dir === target.dir && x.sessionId === target.sessionId),
            ),
          )
          setSelectedKeys((prev) => {
            if (!prev.has(sessionKey(target))) return prev
            const next = new Set(prev)
            next.delete(sessionKey(target))
            return next
          })
          setCursor((c) => Math.max(0, c - 1))
          setDeleteNotice(null)
          setForceArmed(false)
          setDeleteOne(null)
          setMode("list")
        } else {
          // keep the dialog open so the refusal is visible; the outcome
          // carries the freshly-evaluated guard, not the render-time cache
          if (outcome === "live-recent") {
            setForceArmed(true)
            setDeleteNotice("recently active — press y again to delete anyway")
          } else {
            setForceArmed(false)
            setDeleteNotice(
              outcome === "live-marker"
                ? "not deleted: session is running — close it first"
                : "not deleted: some artifacts could not be removed",
            )
          }
          discCache.current = null
        }
      }
      if (input === "n" || key.escape) {
        setDeleteNotice(null)
        setForceArmed(false)
        setDeleteOne(null)
        setMode("list")
      }
    },
    { isActive: mode === "confirm-delete" },
  )

  useInput(
    (input, key) => {
      if (input === "y" && deleteMany) {
        // deleteSessions also sweeps project dirs the batch fully emptied —
        // a kept (live/failed) session keeps its dir and .claude.json entry
        const { deleted, kept, keptRecent } = deleteSessions(
          deleteMany.sessions,
          sessions!,
          forceArmed,
        )
        const deletedKeys = new Set(deleted.map(sessionKey))
        setSessions((s) => s!.filter((x) => !deletedKeys.has(sessionKey(x))))
        setSelectedKeys((prev) => {
          const next = new Set(prev)
          for (const k of deletedKeys) next.delete(k)
          return next
        })
        if (kept.length === 0) {
          setCursor(0)
          setDeleteMany(null)
          setDeleteNotice(null)
          setForceArmed(false)
          setMode("list")
        } else {
          setDeleteMany({ ...deleteMany, sessions: kept })
          // only promise a force retry when it would actually free something
          setDeleteNotice(
            `${deleted.length} deleted, ${kept.length} kept (running or failed)` +
              (keptRecent > 0 && !forceArmed
                ? " — y again deletes recently-active ones too"
                : ""),
          )
          setForceArmed(keptRecent > 0)
        }
      }
      if (input === "n" || key.escape) {
        setDeleteMany(null)
        setDeleteNotice(null)
        setForceArmed(false)
        setMode("list")
      }
    },
    { isActive: mode === "confirm-delete-many" },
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
    setMoveAnalysis(
      analyzeSessionMove(moveSessionSel.sessionId, moveSessionSel.dir),
    )
    setMode("move-confirm")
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
      if (input === "y" && moveSessionSel?.sessionId && moveToDir) {
        const result = moveSession(
          moveSessionSel.sessionId,
          moveSessionSel.dir,
          moveToDir,
        )
        setMoveResult(result)
        if (result.ok) reloadSessions()
        setMode("move-done")
      }
      if (input === "n" || key.escape) setMode("move-dest")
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

  const isSearching = mode === "search"
  const visibleItems =
    mode === "list" || mode === "search"
      ? displayItems.slice(scrollOffset, scrollOffset + listHeight)
      : []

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
      const item = displayItems[cursor]
      const session = item?.kind === "session" ? item.session : null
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
                setSessions((prev) =>
                  prev
                    ? prev.map((s) =>
                        (
                          session.type === "chat"
                            ? s.dir === session.dir
                            : s.sessionId === session.sessionId
                        )
                          ? { ...s, label: val.trim() }
                          : s,
                      )
                    : prev,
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
      const item = displayItems[cursor]
      const session = item?.kind === "session" ? item.session : null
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
                setSessions((prev) =>
                  prev
                    ? prev.map((s) =>
                        s.dir === session.dir
                          ? { ...s, tag: val.trim() || undefined }
                          : s,
                      )
                    : prev,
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

    if (mode === "confirm-delete") {
      const session = deleteOne
      let disc: Discovery | null = null
      if (session?.sessionId) {
        if (discCache.current?.id !== session.sessionId)
          discCache.current = {
            id: session.sessionId,
            disc: (() => {
              try {
                return discoverSession(session.sessionId, CLAUDE_ENV)
              } catch {
                return null
              }
            })(),
          }
        disc = discCache.current.disc
      }
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text>
            Remove{" "}
            <Text color="red" bold>
              {session?.label ?? ""}
            </Text>
            ?
          </Text>
          {session && <Text dimColor>{session.path}</Text>}
          {disc && (
            <Text dimColor>
              {disc.artifacts.length} artifacts (
              {formatBytes(disc.totalBytes)})
              {disc.historyLines > 0 &&
                ` · ${disc.historyLines} prompt history lines`}
              {disc.usageDbRows > 0 && ` · ${disc.usageDbRows} usage rows`}
            </Text>
          )}
          {disc?.liveKind === "marker" && (
            <Text color="red">session is running — close it first</Text>
          )}
          {disc?.liveKind === "recent" && !deleteNotice && (
            <Text color="yellow">recently active — may still be open</Text>
          )}
          {deleteNotice && <Text color="red">{deleteNotice}</Text>}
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
    }

    if (mode === "confirm-delete-many" && deleteMany) {
      // budget: listHeight+2 content rows minus 5 dialog chrome rows and 1
      // spare for the deleteNotice line — verified against Ink at 80×24
      const shown = deleteMany.sessions.slice(0, Math.max(1, listHeight - 5))
      const more = deleteMany.sessions.length - shown.length
      const allCode = deleteMany.sessions.every((s) => s.type === "code")
      return (
        <Box flexDirection="column" paddingX={2}>
          <Text>
            Delete{" "}
            <Text color="red" bold>
              {deleteMany.sessions.length}
            </Text>{" "}
            {deleteMany.sessions.length === 1 ? "session" : "sessions"}
            {deleteMany.label && (
              <>
                {" "}
                for{" "}
                <Text color="red" bold>
                  {deleteMany.label}
                </Text>
              </>
            )}
            ?
          </Text>
          <Text dimColor>
            {allCode
              ? "session history only — project folders are untouched"
              : "chat folders are removed — code project folders are untouched"}
          </Text>
          {deleteNotice && <Text color="red">{deleteNotice}</Text>}
          <Box flexDirection="column" marginTop={1}>
            {shown.map((s) => (
              <Box key={sessionKey(s)} gap={1}>
                <Text color="gray">·</Text>
                <Box flexGrow={1} flexShrink={1} minWidth={0}>
                  <Text dimColor wrap="truncate-end">
                    {s.label}
                  </Text>
                </Box>
                <Box flexShrink={0} minWidth={9} justifyContent="flex-end">
                  <Text dimColor>{s.ago}</Text>
                </Box>
              </Box>
            ))}
            {more > 0 && <Text dimColor> … and {more} more</Text>}
          </Box>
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
          {moveHeader(moveSessionSel?.label)}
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
              {moveSessionSel.label}
            </Text>
            ?
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>from {moveSessionSel.dir.replace(HOME, "~")}</Text>
            <Text dimColor>to {moveToDir.replace(HOME, "~")}</Text>
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>
              rewrites cwd on {moveAnalysis?.lineCount ?? 0} lines · updates{" "}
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
          onConfirm={(selected) => {
            for (const item of selected)
              try {
                item.execute()
              } catch {}
            setMode("list")
            reloadSessions()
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
          const marker = sel ? "›" : picked ? "✓" : s.type === "chat" ? " " : "·"
          // keep the selection visible under the cursor via colour
          const markerColor = picked ? "yellow" : sel ? "green" : "gray"
          return (
            <Box
              key={`${s.dir}-${s.sessionId ?? s.label}`}
              paddingLeft={indent}
              gap={1}
            >
              {s.type === "chat" ? (
                <>
                  <Text color={markerColor}>{marker}</Text>
                  <Text color={sel ? SEL_COLOR : "magenta"}>{ICON_CHAT}</Text>
                </>
              ) : (
                <Text color={markerColor}>{marker}</Text>
              )}
              <Box flexGrow={1} flexShrink={1} minWidth={0}>
                {s.type === "code" && s.title && s.prompt ? (
                  <Text wrap="truncate-end">
                    <Text
                      color={sel ? SEL_COLOR : picked ? "yellow" : "cyan"}
                      bold
                    >
                      {s.title}
                    </Text>
                    <Text color={sel ? SEL_COLOR : picked ? "yellow" : "white"}>
                      {" "}
                      · {s.prompt}
                    </Text>
                  </Text>
                ) : (
                  <Text
                    color={sel ? SEL_COLOR : picked ? "yellow" : "white"}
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
              // most list keys are inert while the search box has focus —
              // only advertise the ones that actually work
              isSearching
                ? [
                    ["↑↓", "nav"],
                    ["enter", "open"],
                    ["tab", "keep filter"],
                    ["esc", "close search"],
                  ]
                : [
                    ...contextHints(displayItems[cursor], selectedKeys.size),
                    ...(tab === "code"
                      ? ([["n", codeFilter === "named" ? "all" : "named"]] as [
                          string,
                          string,
                        ][])
                      : []),
                  ]
            }
          />
        </Box>
      </>
    )
  }

  return (
    <Box flexDirection="column" paddingY={1} width={stdout.columns}>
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
        <Text dimColor>/</Text>
        {isSearching ? (
          <TextInput
            value={search}
            onChange={(v) => {
              setSearch(v)
              setCursor(0)
            }}
            onSubmit={() => {}}
          />
        ) : (
          <Text dimColor>{search || "search…"}</Text>
        )}
        {tab === "code" && codeFilter === "named" && (
          <Text color={SEL_COLOR}>named</Text>
        )}
        {selectedKeys.size > 0 && (
          <Text color="yellow">{selectedKeys.size} selected</Text>
        )}
      </Box>
      {renderContent()}
    </Box>
  )
}

mkdirSync(CHATS_DIR, { recursive: true })

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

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
      await runBanner()
      firstLaunch = false
    }

    const { waitUntilExit } = render(<App />, { exitOnCtrlC: true })
    await waitUntilExit()

    process.stdout.write("\x1b[2J\x1b[H\x1b[?1049l\x1b[2J\x1b[H\x1b[?25h")

    if (!pendingAction) break

    const { type, dir, sessionId, name } = pendingAction
    mkdirSync(dir, { recursive: true })
    if (type === "new" && name) {
      const claudeMdPath = join(dir, "CLAUDE.md")
      if (!existsSync(claudeMdPath)) writeFileSync(claudeMdPath, `# ${name}\n`)
    }
    process.chdir(dir)
    const args =
      type === "resume" && sessionId
        ? ["--resume", sessionId]
        : type === "open"
          ? ["--continue"]
          : name
            ? ["--name", name]
            : []
    spawnSync("claude", args, { stdio: "inherit" })

    if (type === "new") {
      const claudeProjectDir = join(CLAUDE_PROJECTS, toProjectDirName(dir))
      const hasConversation =
        existsSync(claudeProjectDir) &&
        readdirSync(claudeProjectDir)
          .filter((f) => f.endsWith(".jsonl"))
          .some((f) => readFirstPrompt(join(claudeProjectDir, f)) !== "")
      if (!hasConversation) {
        try {
          trashPath(dir)
        } catch {}
        removeSessionLabel(dir)
      }
    }
  }
}
