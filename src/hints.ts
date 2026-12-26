export type HintPair = [key: string, label: string]

export const HINT_GAP = 2

// What goes first when a line is too narrow: the arrows everyone tries anyway,
// then the occasional actions. Opening, deleting, searching and quitting stay.
const DROP_FIRST = ["↑↓", "←→", "←", "→", "a", "m", "n", "r", "t", "p", "M", "space"]

const lineWidth = (pairs: HintPair[]) =>
  pairs.map((pair) => pair.join(" ")).join(" ".repeat(HINT_GAP)).length

// Hints take exactly one line: a second one would make the frame taller than the
// terminal, and Ink then clears the screen on every key.
export const fitHints = (pairs: HintPair[], width: number): HintPair[] => {
  let kept = pairs
  for (const key of DROP_FIRST) {
    if (lineWidth(kept) <= width) return kept
    kept = kept.filter(([candidate]) => candidate !== key)
  }
  while (kept.length > 1 && lineWidth(kept) > width) kept = kept.slice(0, -1)
  return kept
}
