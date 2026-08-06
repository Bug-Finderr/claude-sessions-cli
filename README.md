<div align="center">

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![npm](https://img.shields.io/npm/v/%40kud%2Fclaude-sessions-cli?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@kud/claude-sessions-cli)
[![MIT](https://img.shields.io/badge/licence-MIT-22C55E?style=flat-square)](LICENSE)

**TUI session manager for Claude Code**

<a href="https://kud.io/projects/claude-sessions-cli">Website</a> · <a href="https://kud.io/projects/claude-sessions-cli/docs">Documentation</a>

</div>

## Features

- **Three-tab interface** — Code sessions grouped by project, Chat sessions with pins and tag folders, and a Scheduled tab.
- **Named sessions** — sessions with a Claude title display as `name · prompt` so you can tell them apart at a glance.
- **Named filter** — press `n` on the Code tab to show only named sessions.
- **Instant resume** — press `enter` on any session and Claude Code opens right where you left off, using `--resume`, `--continue`, or `--name` automatically.
- **Pin and tag chat sessions** — star important chats to the top, group others into collapsible `#tag` folders.
- **Auto CLAUDE.md creation** — new chat sessions get a `CLAUDE.md` bootstrapped automatically; preview any session's file in-place with `m`.
- **Clean mode** — run `claude-sessions clean` for interactive cleanup of ghost entries, history-less projects, and orphaned history folders.
- **Live search** — filter sessions by name or path as you type with `/`.
- **Move sessions** — relocate a session between project folders with `M`.
- **Rename sessions** — press `r` to rename any session in-place.
- **Session delete** — press `d` to delete a session or all sessions in a group.

![preview](assets/preview.png)

## Added in this fork

[Bug-Finderr/claude-sessions-cli](https://github.com/Bug-Finderr/claude-sessions-cli) extends the upstream tool with complete, safe deletion:

- **Complete deletion** — removes every artifact a session leaves under the Claude config dir (transcript + sidecar dirs, checkpoints, tasks, jobs, session-env, image-cache, security warnings, debug logs), plus its lines in `history.jsonl`, its entries in `.claude.json`, and its rows in `usage.db`.
- **Delete preview** — the confirm dialog shows artifact count, size on disk, prompt-history lines, and usage rows before you say yes.
- **Live-session guard** — refuses to delete a session that is still running (PID markers + recent-activity check), and tells you instead of silently skipping. A session that merely *looks* recent (e.g. you just exited it) can be force-deleted with a second `y`; a session with a live process never can.
- **Multi-select** — `space` selects sessions, `a` selects everything in view, `d` deletes the batch; project dirs emptied by the batch are swept too.
- **Orphan sweep** — Clean mode also finds session artifacts whose transcript is already gone and recycles them in one batch.
- **Windows support** — recycle-bin deletion via PowerShell, correct path splitting, Explorer reveal.
- **Safety by default** — everything goes to the trash/recycle bin, shared files are edited atomically and only after all artifact deletions succeed, and user backups like `<id>.jsonl.bak` are never touched.
- **Tests** — the deletion engine and batch semantics are covered by a fixture-based suite (`npm test`).

## Install

```sh
npm install -g @kud/claude-sessions-cli
```

## Usage

```console
$ claude-sessions
$ claude-sessions clean
$ claude-sessions --no-banner
```

## Development

```sh
git clone https://github.com/kud/claude-sessions-cli.git
cd claude-sessions-cli
npm install
npm run dev
```

📚 **Full documentation → [claude-sessions-cli/docs](https://kud.io/projects/claude-sessions-cli/docs)**
