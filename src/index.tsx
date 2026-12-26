#!/usr/bin/env node
import { enableCompileCache } from "module"

// Windows looks in the current folder before PATH, so a project could bring its
// own claude.exe.
process.env.NoDefaultCurrentDirectoryInExePath = "1"

// Static imports hoist above any statement, so the app loads dynamically to be
// covered by the cache.
enableCompileCache()
await import("./app.js")
