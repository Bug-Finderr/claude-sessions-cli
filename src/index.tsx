#!/usr/bin/env node
import { enableCompileCache } from "module"

// Static imports hoist above any statement, so the app loads dynamically to be
// covered by the cache.
enableCompileCache()
await import("./app.js")
