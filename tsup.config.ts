import { defineConfig } from "tsup"

export default defineConfig({
  entry: ["src/index.tsx", "src/app.tsx"],
  format: ["esm"],
  clean: true,
  // matches package.json engines; without a node target esbuild assumes the
  // node: import prefix is unsupported and rewrites node:sqlite to a bare
  // "sqlite" package import, which crashes at startup
  target: "node22",
})
