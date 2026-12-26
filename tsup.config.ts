import { defineConfig } from "tsup"

// Packages go into the bundle because they are all devDependencies: loading Ink
// from its many separate files takes longer than the rest of the launch.
export default defineConfig({
  entry: ["src/index.tsx"],
  format: ["esm"],
  clean: true,
  // Ink imports its devtools only when DEV=true, and does not install them.
  external: ["react-devtools-core"],
  define: { "process.env.NODE_ENV": '"production"' },
  // For the CommonJS packages in the bundle.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
})
