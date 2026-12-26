<div align="center">

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.8-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![npm](https://img.shields.io/npm/v/%40kud%2Fclaude-sessions-cli?style=flat-square&color=CB3837)](https://www.npmjs.com/package/@kud/claude-sessions-cli)
[![MIT](https://img.shields.io/badge/licence-MIT-22C55E?style=flat-square)](LICENSE)

**TUI session manager for Claude Code**

<a href="https://kud.io/projects/claude-sessions-cli">Website</a> · <a href="https://kud.io/projects/claude-sessions-cli/docs">Documentation</a>

</div>

## Features

- **Two tabs** — Code sessions grouped by project, and Chat sessions with pins and tag folders.
- **Named sessions** — sessions with a Claude title display as `name · prompt` so you can tell them apart at a glance.
- **Named filter** — press `n` on the Code tab to show only named sessions.
- **Instant resume** — press `enter` on any session and Claude Code opens right where you left off.
- **Pin and tag chat sessions** — star important chats to the top, group others into collapsible `#tag` folders.
- **Auto CLAUDE.md creation** — new chat sessions get a `CLAUDE.md` bootstrapped automatically; preview any session's file in-place with `m`.
- **Clean mode** — run `claude-sessions clean` for interactive cleanup of ghost entries, history-less projects, and orphaned history folders.
- **Live search** — filter sessions by name or path as you type with `/`.
- **Move sessions** — relocate a session between project folders with `M`.
- **Rename sessions** — press `r` to rename any session in-place.
- **Session delete** — press `d` to delete a session or all sessions in a group.

![preview](assets/preview.png)

## Added in this fork

[Bug-Finderr/claude-sessions-cli](https://github.com/Bug-Finderr/claude-sessions-cli) adds to [the original](https://github.com/kud/claude-sessions-cli):

- **Every session**: also those that ran in a worktree or the home folder, which have no entry in `.claude.json`.
- **Complete deletion**: the transcript and everything else Claude Code keeps for a session: subagents, checkpoints, tasks, jobs, pasted images, debug logs, prompt history. For a single session, the dialog says how much before you confirm.
- **Guards**: a running session is never deleted, and one that was active in the last 15 minutes only after a second `y`. Project memory and backups beside the transcripts stay.
- **Multi-select**: `space` selects, `a` selects everything in view, `d` deletes the selection.
- **Leftovers**: clean mode also finds files of sessions whose transcript is gone.
- **Windows**: recycle bin, paths and Explorer.

Everything goes to the trash or recycle bin. Windows cannot recycle paths over 259 characters, so those are left in place and the app says so.

## Install

```sh
npm install -g --allow-git=root github:Bug-Finderr/claude-sessions-cli
```

`@kud/claude-sessions-cli` on npm is the original, without the changes above.
Linux also needs a `trash` command, for example from `trash-cli`.

## Usage

```console
$ claude-sessions
$ claude-sessions clean
```

## Development

```sh
git clone https://github.com/Bug-Finderr/claude-sessions-cli.git
cd claude-sessions-cli
npm install
npm run dev
```

📚 **Full documentation → [claude-sessions-cli/docs](https://kud.io/projects/claude-sessions-cli/docs)**
