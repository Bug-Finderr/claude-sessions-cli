import { defineConfig } from "tsup"

// Everything goes into the bundle: loading Ink from its many separate files takes
// longer than the rest of the launch.
export default defineConfig({
  entry: ["src/index.tsx", "src/app.tsx"],
  format: ["esm"],
  clean: true,
  // Ink imports its devtools only when DEV=true, and does not install them.
  external: ["react-devtools-core"],
  noExternal: [/^(?!react-devtools-core$)/],
  define: { "process.env.NODE_ENV": '"production"' },
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
})
