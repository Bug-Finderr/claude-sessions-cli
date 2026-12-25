import { open } from "fs/promises"
import type { FileHandle } from "fs/promises"

export type TranscriptMeta = { title: string; prompt: string }
export type TranscriptFile = { path: string; mtime: number; size: number }

const HEAD_CHUNK = 64 * 1024
const SCAN_CHUNK = 1024 * 1024
// Scan chunks overlap by this much, so a title line cut by a chunk edge is whole
// in the next one. Title lines are a few hundred bytes.
const SCAN_OVERLAP = 64 * 1024
const MAX_PROMPT_LINES = 200
const MAX_PROMPT_LINE_BYTES = 32 * 1024 * 1024
const CONCURRENT_READS = 6
const NEWLINE = 0x0a
const SPACE = 0x20
// Quotes included: inside another JSON string they are escaped, so a transcript
// that merely talks about titles does not match.
const TITLE_MARKER = Buffer.from('-title"')
const USER_MARKER = Buffer.from('"user"')
const CWD_FIELD = /"cwd":("(?:[^"\\]|\\["\\/bfnrt])*")/g

export const normaliseSessionText = (value: string) =>
  value
    .trim()
    .replace(/^#+\s+/, "")
    .replace(/^[-*+]\s+(?:\[[ xX]\]\s*)?/, "")
    .replace(/[*`]+/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 200)

const parseLine = (line: Buffer) => {
  try {
    return JSON.parse(line.toString("utf8"))
  } catch {
    return undefined
  }
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map(({ type, text }) => (type === "image" ? "[image]" : (text ?? "")))
    .filter((text) => !text.startsWith("<"))
    .join(" ")
    .trim()
}

const promptOf = (line: Buffer): string | undefined => {
  if (!line.includes(USER_MARKER)) return undefined
  const entry = parseLine(line)
  if (entry?.type !== "user" || entry.isMeta || entry.isCompactSummary)
    return undefined
  const text = textOf(entry.message?.content)
  return !text || text.startsWith("<") || text.includes("tool_use_id")
    ? undefined
    : normaliseSessionText(text)
}

const readAt = async (file: FileHandle, start: number, length: number) => {
  const { buffer, bytesRead } = await file.read(
    Buffer.allocUnsafe(length),
    0,
    length,
    start,
  )
  return buffer.subarray(0, bytesRead)
}

const readPrompt = async (file: FileHandle): Promise<string> => {
  let pending: Buffer = Buffer.alloc(0)
  let position = 0
  let seen = 0
  let chunkSize = HEAD_CHUNK
  while (true) {
    const chunk = await readAt(file, position, chunkSize)
    const atEnd = chunk.length === 0
    position += chunk.length
    // Doubling keeps a single very long line from being copied over and over.
    chunkSize *= 2
    pending = Buffer.concat([pending, chunk])
    let from = 0
    while (from < pending.length) {
      const newline = pending.indexOf(NEWLINE, from)
      if (newline === -1 && !atEnd) break
      const end = newline === -1 ? pending.length : newline
      const line = pending.subarray(from, end)
      from = end + 1
      if (!line.some((byte) => byte > SPACE)) continue
      if (++seen > MAX_PROMPT_LINES) return ""
      const prompt = promptOf(line)
      if (prompt !== undefined) return prompt
    }
    if (atEnd) return ""
    pending = pending.subarray(from)
    if (pending.length > MAX_PROMPT_LINE_BYTES) return ""
  }
}

// The last title wins and can sit anywhere, so read backwards and stop at the
// first one found. One that Claude made up only counts when nobody chose one.
const readTitle = async (file: FileHandle, size: number): Promise<string> => {
  let generated = ""
  for (let end = size, start = 0; end > 0; end = start) {
    // Nearly always in the last few KB.
    start = Math.max(0, end - (end === size ? HEAD_CHUNK : SCAN_CHUNK))
    const length = Math.min(size, end + SCAN_OVERLAP) - start
    const chunk = await readAt(file, start, length)
    const reachesEnd = start + length >= size
    let match = chunk.lastIndexOf(TITLE_MARKER)
    while (match !== -1) {
      const before = chunk.lastIndexOf(NEWLINE, match)
      if (before === -1 && start > 0) break
      const after = chunk.indexOf(NEWLINE, match)
      if (after !== -1 || reachesEnd) {
        const entry = parseLine(
          chunk.subarray(before + 1, after === -1 ? chunk.length : after),
        )
        const title = normaliseSessionText(entry?.customTitle ?? "")
        if (title) return title
        generated ||= normaliseSessionText(entry?.aiTitle ?? "")
      }
      if (before <= 0) break
      match = chunk.lastIndexOf(TITLE_MARKER, before - 1)
    }
  }
  return generated
}

export const readTranscript = async (
  path: string,
  size: number,
): Promise<TranscriptMeta> => {
  await using file = await open(path)
  return { prompt: await readPrompt(file), title: await readTitle(file, size) }
}

// The folders a session ran in, as far as both ends of its transcript tell.
// Entering a worktree moves all of it, so the start alone can name another one.
export const readCwds = async (
  path: string,
  size: number,
): Promise<string[]> => {
  await using file = await open(path)
  const ends = await Promise.all(
    [0, Math.max(0, size - HEAD_CHUNK)].map((start) =>
      readAt(file, start, HEAD_CHUNK),
    ),
  )
  return ends.flatMap((end) =>
    [...end.toString("utf8").matchAll(CWD_FIELD)].map(([, cwd]) =>
      JSON.parse(cwd!),
    ),
  )
}

export const readPromptFrom = async (path: string): Promise<string> => {
  await using file = await open(path)
  return await readPrompt(file)
}

const known = new Map<string, TranscriptFile & { meta: TranscriptMeta }>()

export const knownMeta = ({
  path,
  mtime,
  size,
}: TranscriptFile): TranscriptMeta | undefined => {
  const entry = known.get(path)
  return entry?.mtime === mtime && entry.size === size ? entry.meta : undefined
}

// Never rejects: an unreadable transcript simply has no title and no prompt.
export const readMetas = async (
  files: TranscriptFile[],
  onRead: () => void,
  isStale: () => boolean,
) => {
  const rest = files.values()
  const work = async () => {
    for (const file of rest) {
      const meta = await readTranscript(file.path, file.size).catch(() => ({
        title: "",
        prompt: "",
      }))
      if (isStale()) return
      known.set(file.path, { ...file, meta })
      onRead()
    }
  }
  await Promise.all(Array.from({ length: CONCURRENT_READS }, work))
}
