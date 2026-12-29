/**
 * apply-patch — multi-file patch tool for OpenCode V2.
 *
 * Adds an `apply_patch` tool (DSH/Codex-style `*** Begin Patch` format) for every
 * model, including DeepSeek models: OpenCode 2.6.x hides its built-in `patch`
 * tool unless the model id/modelID contains "gpt-", so non-GPT models only get
 * `edit` and `write`. This plugin exposes the same patch format under a name
 * that is not filtered out.
 *
 * Single self-contained file: parser, updater, permission assert via
 * ctx.permission.assert (action "edit") and diff metadata for the UI.
 */

import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"

const TOOL_NAME = "apply_patch"

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === "string") return code
  }
  return undefined
}

const GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`

const DESCRIPTION = `Apply a patch to create, update, delete, or move files. Prefer it over multiple edit/write calls when a change spans several files or separated regions. The whole patch is verified before anything is written; a rejected patch changes nothing.

The patch text must start with "*** Begin Patch" and end with "*** End Patch", with one or more file sections in between:
- "*** Add File: <path>" creates a file. Every following content line must start with "+" (a line containing only "+" adds an empty line).
- "*** Delete File: <path>" deletes an existing file. It has no body lines.
- "*** Update File: <path>" edits an existing file in place. It may be followed by "*** Move to: <new path>" to rename/move the file, then one or more hunks. Each hunk starts with "@@" or "@@ <context>" (a line of existing text that locates the hunk) and contains lines prefixed with a space (unchanged context), "-" (removed) or "+" (added). An empty line in a hunk is treated as an empty context line. "*** End of File" after the last hunk anchors it at the end of the file.

Example:
*** Begin Patch
*** Add File: hello.txt
+Hello world
*** Update File: src/app.py
*** Move to: src/main.py
@@ def greet():
-print("Hi")
+print("Hello, world!")
*** Delete File: obsolete.txt
*** End Patch

Paths are relative to the session working directory (absolute paths and ~ are accepted). Read a file before updating it. Hunks are matched against existing lines in order: exact match first, then ignoring trailing whitespace, then ignoring surrounding whitespace, then after normalizing typographic quotes, dashes and spaces. If a hunk cannot be found the patch fails and nothing is written.`

/* ------------------------------ patch parser ------------------------------ */

interface Chunk {
  oldLines: string[]
  newLines: string[]
  changeContext?: string
  endOfFile?: boolean
}

type Hunk =
  | { type: "add"; path: string; contents: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; movePath?: string; chunks: Chunk[] }

function isFileHeader(line: string): boolean {
  return (
    line === "*** End Patch" ||
    line.startsWith("*** Add File: ") ||
    line.startsWith("*** Delete File: ") ||
    line.startsWith("*** Update File: ")
  )
}

/** Unwrap a `cat <<'EOF' ... EOF` heredoc if the model wrapped the patch in one. */
function unwrapHeredoc(text: string): string {
  const m = /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/.exec(text)
  return m ? m[3] : text
}

function parsePatch(patchText: string): Hunk[] {
  const raw = unwrapHeredoc(patchText.trim())
  const lines = raw.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))
  const first = lines[0]?.trim() === "*** Begin Patch" ? 0 : -1
  const last = lines[lines.length - 1]?.trim() === "*** End Patch" ? lines.length - 1 : -1
  if (first === -1) {
    throw new Error("The first line of the patch must be '*** Begin Patch'")
  }
  if (last === -1 || first >= last) {
    throw new Error("The last line of the patch must be '*** End Patch'")
  }

  const hunks: Hunk[] = []
  let i = first + 1
  while (i < last) {
    const rawLine = lines[i]
    const line = rawLine.trim()

    if (i === first + 1 && line.startsWith("*** Environment ID:") && line.slice(19).trim()) {
      i++
      continue
    }

    if (line.startsWith("*** Add File: ")) {
      const filePath = line.slice(14).trim()
      const parsed = parseAddFile(lines, i + 1, last, filePath)
      hunks.push({ type: "add", path: filePath, contents: parsed.contents })
      i = parsed.next
      continue
    }

    if (line.startsWith("*** Delete File: ")) {
      const filePath = line.slice(17).trim()
      const next = lines[i + 1]?.trim()
      if (i + 1 < last && next !== undefined && !isFileHeader(next)) {
        if (next.startsWith("*** ")) {
          throw new Error(
            `Invalid hunk at line ${i + 2}: '${next}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
          )
        }
        throw new Error(
          `Invalid hunk at line ${i + 2}: Unexpected line after Delete File '${filePath}': '${next}'. Delete hunks do not contain body lines`,
        )
      }
      hunks.push({ type: "delete", path: filePath })
      i++
      continue
    }

    if (line.startsWith("*** Update File: ")) {
      const filePath = line.slice(17).trim()
      let j = i + 1
      let movePath: string | undefined
      const moveLine = lines[j]?.trimEnd()
      if (moveLine === "*** Move to:" || moveLine?.startsWith("*** Move to: ")) {
        movePath = moveLine.slice(13).trim()
        if (!movePath) {
          throw new Error(`Invalid hunk at line ${j + 1}: Move destination for '${filePath}' must not be empty`)
        }
        j++
      }
      const parsed = parseUpdateChunks(lines, j, last, filePath, i)
      hunks.push({ type: "update", path: filePath, movePath, chunks: parsed.chunks })
      i = parsed.next
      continue
    }

    throw new Error(
      `Invalid hunk at line ${i + 1}: '${line}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`,
    )
  }
  return hunks
}

function parseAddFile(
  lines: string[],
  start: number,
  end: number,
  filePath: string,
): { contents: string; next: number } {
  let contents = ""
  let i = start
  while (i < end && !isFileHeader(lines[i].trim())) {
    if (!lines[i].startsWith("+")) {
      const got = lines[i].trim()
      throw new Error(
        `Invalid hunk at line ${i + 1}: Invalid Add File line for '${filePath}': expected a line starting with '+', got '${got}'`,
      )
    }
    contents += `${lines[i].slice(1)}\n`
    i++
  }
  return { contents, next: i }
}

function parseUpdateChunks(
  lines: string[],
  start: number,
  end: number,
  filePath: string,
  headerIndex: number,
): { chunks: Chunk[]; next: number } {
  const chunks: Chunk[] = []
  let i = start
  let afterEof = false

  while (i < end) {
    const rawLine = lines[i]
    const line = rawLine.trimEnd()

    if (afterEof) {
      if (line === "") {
        i++
        continue
      }
      if (line === "@@" || line.startsWith("@@ ")) {
        afterEof = false
      } else if (isFileHeader(line)) {
        break
      } else {
        throw new Error(
          `Invalid hunk at line ${i + 1}: Expected update hunk to start with a @@ context marker, got: '${rawLine}'`,
        )
      }
    }

    if (line === "*** End of File") {
      const prev = chunks[chunks.length - 1]
      if (prev && prev.oldLines.length === 0 && prev.newLines.length === 0) {
        throw new Error(`Invalid hunk at line ${i + 1}: Update hunk does not contain any lines`)
      }
      if (prev) prev.endOfFile = true
      afterEof = true
      i++
      continue
    }

    if (isFileHeader(line)) break

    if (line === "@@" || line.startsWith("@@ ")) {
      const prev = chunks[chunks.length - 1]
      if (prev && prev.oldLines.length === 0 && prev.newLines.length === 0) {
        throw new Error(
          `Invalid hunk at line ${i + 1}: Unexpected line found in update hunk: '${rawLine}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`,
        )
      }
      chunks.push({
        oldLines: [],
        newLines: [],
        changeContext: line === "@@" ? undefined : line.slice(3),
      })
      i++
      continue
    }

    if (chunks.length === 0) chunks.push({ oldLines: [], newLines: [] })
    const current = chunks[chunks.length - 1]

    if (rawLine === "") {
      current.oldLines.push("")
      current.newLines.push("")
      i++
      continue
    }
    if (rawLine.startsWith(" ")) {
      current.oldLines.push(rawLine.slice(1))
      current.newLines.push(rawLine.slice(1))
      i++
      continue
    }
    if (rawLine.startsWith("-")) {
      current.oldLines.push(rawLine.slice(1))
      i++
      continue
    }
    if (rawLine.startsWith("+")) {
      current.newLines.push(rawLine.slice(1))
      i++
      continue
    }

    const hasLines = current.oldLines.length > 0 || current.newLines.length > 0
    throw new Error(
      `Invalid hunk at line ${i + 1}: ${
        hasLines
          ? `Expected update hunk to start with a @@ context marker, got: '${rawLine}'`
          : `Unexpected line found in update hunk: '${rawLine}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`
      }`,
    )
  }

  if (chunks.length === 0) {
    throw new Error(`Invalid hunk at line ${headerIndex + 1}: Update file hunk for path '${filePath}' is empty`)
  }

  const lastChunk = chunks[chunks.length - 1]
  if (lastChunk.oldLines.length === 0 && lastChunk.newLines.length === 0) {
    const got = (lines[i] ?? "").trim()
    throw new Error(
      `Invalid hunk at line ${i + 1}: ${
        got === "*** End Patch"
          ? "Update hunk does not contain any lines"
          : `Unexpected line found in update hunk: '${got}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`
      }`,
    )
  }

  return { chunks, next: i }
}

/* ------------------------------ patch updater ------------------------------ */

function stripBom(text: string): { bom: boolean; text: string } {
  const stripped = text.replace(/^\uFEFF+/, "")
  return { bom: stripped.length !== text.length, text: stripped }
}

function isConsistentCrlf(text: string): boolean {
  return text.includes("\r\n") && !text.startsWith("\n") && !/[^\r]\n/.test(text)
}

function normalizeForMatch(v: string): string {
  return v
    .normalize("NFC")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
}

type LineComparator = (a: string, b: string) => boolean

const COMPARATORS: LineComparator[] = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => normalizeForMatch(a.trim()) === normalizeForMatch(b.trim()),
]

function matchesAt(lines: string[], pattern: string[], at: number, cmp: LineComparator): boolean {
  for (let k = 0; k < pattern.length; k++) {
    if (!cmp(lines[at + k], pattern[k])) return false
  }
  return true
}

function seekSequence(lines: string[], pattern: string[], start: number, fromEnd: boolean): number {
  if (pattern.length === 0) return -1
  if (fromEnd) {
    const at = lines.length - pattern.length
    if (at < start) return -1
    for (const cmp of COMPARATORS) {
      if (matchesAt(lines, pattern, at, cmp)) return at
    }
    return -1
  }
  for (const cmp of COMPARATORS) {
    for (let at = start; at <= lines.length - pattern.length; at++) {
      if (matchesAt(lines, pattern, at, cmp)) return at
    }
  }
  return -1
}

function squashLine(line: string): string {
  return normalizeForMatch(line).replace(/\s+/g, " ").trim()
}

function hasMeaningfulText(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

function truncateForHint(line: string, max = 200): string {
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function formatClosestWindow(lines: string[], first: number, last: number): string {
  const maxLines = 12
  const start = Math.max(0, first)
  const end = Math.min(lines.length, Math.max(last + 1, start + 1), start + maxLines)
  const out = ["The closest lines in the file:"]
  for (let i = start; i < end; i++) out.push(`${i + 1}: ${truncateForHint(lines[i])}`)
  return out.join("\n")
}

function lineBigrams(text: string): Set<string> {
  const grams = new Set<string>()
  if (text.length === 1) grams.add(text)
  for (let i = 0; i < text.length - 1; i++) grams.add(text.slice(i, i + 2))
  return grams
}

function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const gram of a) if (b.has(gram)) shared++
  return (2 * shared) / (a.size + b.size)
}

/**
 * Best-effort "closest lines" hint for a failed hunk: aligns the expected
 * lines against the file (at least half of the meaningful lines must share a
 * normalized form at one offset), or falls back to the most similar single
 * line by character-bigram Dice similarity.
 */
function closestLinesHint(lines: string[], pattern: string[], fromIndex: number): string | undefined {
  if (lines.length === 0 || pattern.length === 0) return undefined
  const squashedFile = lines.map(squashLine)
  const squashedPattern = pattern.map(squashLine)

  const alignHint = (minFileIndex: number): string | undefined => {
    const positions = new Map<string, number[]>()
    for (let i = minFileIndex; i < squashedFile.length; i++) {
      const text = squashedFile[i]
      if (!hasMeaningfulText(text)) continue
      const list = positions.get(text)
      if (list) list.push(i)
      else positions.set(text, [i])
    }

    let meaningful = 0
    const offsets = new Map<number, number>()
    for (let j = 0; j < squashedPattern.length; j++) {
      const text = squashedPattern[j]
      if (!hasMeaningfulText(text)) continue
      meaningful++
      for (const i of positions.get(text) ?? []) offsets.set(i - j, (offsets.get(i - j) ?? 0) + 1)
    }

    let bestOffset = 0
    let bestCount = 0
    for (const [offset, count] of offsets) {
      if (count > bestCount) {
        bestCount = count
        bestOffset = offset
      }
    }
    if (bestCount === 0 || bestCount * 2 < meaningful) return undefined

    const matched: number[] = []
    for (let j = 0; j < squashedPattern.length; j++) {
      const fileIndex = bestOffset + j
      if (fileIndex < minFileIndex || fileIndex >= squashedFile.length) continue
      const text = squashedPattern[j]
      if (!hasMeaningfulText(text)) continue
      if (squashedFile[fileIndex] === text) matched.push(fileIndex)
    }
    if (matched.length === 0) return undefined
    return formatClosestWindow(lines, Math.max(0, matched[0] - 1), matched[matched.length - 1])
  }

  const nearCursor = alignHint(Math.max(0, fromIndex))
  if (nearCursor) return nearCursor
  if (fromIndex > 0) {
    const anywhere = alignHint(0)
    if (anywhere) return anywhere
  }

  // Fuzzy fallback for a hunk whose lines share no exact normalized line with the file.
  const fileGrams = squashedFile.map((text) => (hasMeaningfulText(text) ? lineBigrams(text) : undefined))
  let bestFile = -1
  let bestScore = 0
  for (const text of squashedPattern) {
    if (!hasMeaningfulText(text)) continue
    const patternGrams = lineBigrams(text)
    for (let i = 0; i < squashedFile.length; i++) {
      const grams = fileGrams[i]
      if (!grams) continue
      const score = diceSimilarity(patternGrams, grams)
      if (score > bestScore) {
        bestScore = score
        bestFile = i
      }
    }
  }
  if (bestFile >= 0 && bestScore >= 0.5) {
    return formatClosestWindow(lines, Math.max(0, bestFile - 2), bestFile + 2)
  }
  return undefined
}

function withClosestHint(base: string, lines: string[], pattern: string[], fromIndex: number): string {
  const hint = closestLinesHint(lines, pattern, fromIndex)
  return hint ? `${base}\n\n${hint}` : base
}

function computeReplacements(lines: string[], filePath: string, chunks: Chunk[]): Array<[number, number, string[]]> {
  const replacements: Array<[number, number, string[]]> = []
  let index = 0

  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const found = seekSequence(lines, [chunk.changeContext], index, false)
      if (found === -1) {
        throw new Error(
          withClosestHint(
            `Failed to find context '${chunk.changeContext}' in ${filePath}`,
            lines,
            [chunk.changeContext],
            index,
          ),
        )
      }
      index = found + 1
    }

    if (chunk.oldLines.length === 0) {
      replacements.push([lines.length, 0, chunk.newLines])
      continue
    }

    let oldLines = chunk.oldLines
    let newLines = chunk.newLines
    let found = seekSequence(lines, oldLines, index, Boolean(chunk.endOfFile))

    if (found === -1 && oldLines[oldLines.length - 1] === "") {
      oldLines = oldLines.slice(0, -1)
      if (newLines[newLines.length - 1] === "") newLines = newLines.slice(0, -1)
      found = seekSequence(lines, oldLines, index, Boolean(chunk.endOfFile))
    }

    if (found === -1 && chunk.oldLines.every((l) => l === "")) {
      const count = chunk.oldLines.length
      const what = count === 1 ? "an expected blank line" : `${count} consecutive blank lines`
      throw new Error(`Failed to find ${what} in ${filePath}`)
    }

    if (found === -1) {
      throw new Error(
        withClosestHint(
          `Failed to find expected lines in ${filePath}:\n${chunk.oldLines.join("\n")}`,
          lines,
          chunk.oldLines,
          index,
        ),
      )
    }

    replacements.push([found, oldLines.length, newLines])
    index = found + oldLines.length
  }

  return replacements.sort((a, b) => a[0] - b[0])
}

/** Apply update chunks to a file's full text, preserving BOM and consistent CRLF. */
function applyUpdate(fullText: string, filePath: string, chunks: Chunk[]): string {
  const parsed = stripBom(fullText)
  const crlf = isConsistentCrlf(parsed.text)
  const lfText = crlf ? parsed.text.replace(/\r\n/g, "\n") : parsed.text

  const lines = lfText.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()

  const replacements = computeReplacements(lines, filePath, chunks)
  for (const [start, del, ins] of replacements.reverse()) {
    lines.splice(start, del, ...ins)
  }
  lines.push("")

  let out = lines.join("\n")
  if (crlf) out = out.replace(/\n/g, "\r\n")
  return (parsed.bom ? "\uFEFF" : "") + out
}

/* ------------------------------ diff metadata ------------------------------ */

interface DiffOp {
  type: "equal" | "delete" | "insert"
  line: string
}

function splitDiffLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  return lines
}

function myersDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length
  const m = b.length
  const max = n + m
  const offset = max
  const v = new Int32Array(2 * max + 2)
  const trace: Int32Array[] = []
  let found = false

  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
  }

  const ops: DiffOp[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d > 0; d--) {
    const pv = trace[d]
    const k = x - y
    let prevK: number
    if (k === -d || (k !== d && pv[offset + k - 1] < pv[offset + k + 1])) prevK = k + 1
    else prevK = k - 1
    const prevX = pv[offset + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push({ type: "equal", line: a[x - 1] })
      x--
      y--
    }
    if (x === prevX) {
      ops.push({ type: "insert", line: b[y - 1] })
      y--
    } else {
      ops.push({ type: "delete", line: a[x - 1] })
      x--
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ type: "equal", line: a[x - 1] })
    x--
    y--
  }
  while (x > 0) {
    ops.push({ type: "delete", line: a[x - 1] })
    x--
  }
  while (y > 0) {
    ops.push({ type: "insert", line: b[y - 1] })
    y--
  }
  return ops.reverse()
}

function computeDiffOps(a: string[], b: string[]): DiffOp[] {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const aMid = a.slice(prefix, a.length - suffix)
  const bMid = b.slice(prefix, b.length - suffix)
  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i++) ops.push({ type: "equal", line: a[i] })

  if (aMid.length === 0) {
    for (const line of bMid) ops.push({ type: "insert", line })
  } else if (bMid.length === 0) {
    for (const line of aMid) ops.push({ type: "delete", line })
  } else if (aMid.length + bMid.length > 1600 || aMid.length * bMid.length > 2_000_000) {
    // Huge rewrite: keep the metadata diff coarse instead of spending memory on Myers.
    for (const line of aMid) ops.push({ type: "delete", line })
    for (const line of bMid) ops.push({ type: "insert", line })
  } else {
    ops.push(...myersDiff(aMid, bMid))
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ type: "equal", line: a[i] })
  return ops
}

function unifiedDiff(before: string, after: string): { patch: string; additions: number; deletions: number } {
  const a = splitDiffLines(before)
  const b = splitDiffLines(after)
  const ops = computeDiffOps(a, b)

  let additions = 0
  let deletions = 0
  let oldPos = 1
  let newPos = 1
  const annotated = ops.map((op) => {
    const current = { ...op, oldPos, newPos }
    if (op.type === "equal") {
      oldPos++
      newPos++
    } else if (op.type === "delete") {
      deletions++
      oldPos++
    } else {
      additions++
      newPos++
    }
    return current
  })

  const CONTEXT = 3
  const hunks: string[] = []
  let i = 0
  while (i < annotated.length) {
    if (annotated[i].type === "equal") {
      i++
      continue
    }
    const start = Math.max(0, i - CONTEXT)
    let lastChange = i
    let j = i
    while (j < annotated.length) {
      if (annotated[j].type !== "equal") {
        lastChange = j
        j++
        continue
      }
      let k = j
      while (k < annotated.length && annotated[k].type === "equal") k++
      if (k >= annotated.length) break
      if (k - j <= CONTEXT * 2) {
        j = k
        continue
      }
      break
    }
    const end = Math.min(annotated.length, lastChange + 1 + CONTEXT)
    const slice = annotated.slice(start, end)
    let oldCount = 0
    let newCount = 0
    const body: string[] = []
    for (const op of slice) {
      if (op.type === "equal") {
        oldCount++
        newCount++
        body.push(` ${op.line}`)
      } else if (op.type === "delete") {
        oldCount++
        body.push(`-${op.line}`)
      } else {
        newCount++
        body.push(`+${op.line}`)
      }
    }
    const oldStart = oldCount === 0 ? slice[0].oldPos - 1 : slice[0].oldPos
    const newStart = newCount === 0 ? slice[0].newPos - 1 : slice[0].newPos
    const fmt = (n: number, count: number) => `${n}${count === 1 ? "" : `,${count}`}`
    hunks.push(`@@ -${fmt(oldStart, oldCount)} +${fmt(newStart, newCount)} @@\n${body.join("\n")}`)
    i = end
  }

  return {
    patch: hunks.length ? `${hunks.join("\n")}\n` : "",
    additions,
    deletions,
  }
}

/* ------------------------------ filesystem plan ------------------------------ */

interface PlannedAdd {
  type: "add"
  abs: string
  content: string
  before: string
  after: string
  status: "added"
}

interface PlannedDelete {
  type: "delete"
  abs: string
  before: string
  after: string
  status: "deleted"
}

interface PlannedUpdate {
  type: "update"
  abs: string
  moveAbs?: string
  content: string
  before: string
  after: string
  status: "modified"
}

type Planned = PlannedAdd | PlannedDelete | PlannedUpdate

function resolveTarget(cwd: string, target: string): string {
  let value = target.trim()
  if (value === "~") value = homedir()
  else if (value.startsWith("~/") || value.startsWith("~\\")) value = path.join(homedir(), value.slice(2))
  return path.resolve(cwd, value)
}

function permissionResource(cwd: string, abs: string): string {
  const resolved = path.resolve(abs)
  const rel = path.relative(path.resolve(cwd), resolved)
  const outside = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  const value = outside ? resolved : rel
  return value.split(path.sep).join("/")
}

function fileKey(abs: string): string {
  const normalized = path.normalize(abs)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

async function readTextFile(abs: string): Promise<string | null> {
  try {
    const info = await stat(abs)
    if (info.isDirectory()) throw new Error(`Path is a directory, not a file: ${abs}`)
    const bytes = await readFile(abs)
    try {
      // ignoreBOM keeps U+FEFF in the string so the updater can preserve it.
      return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(bytes)
    } catch {
      throw new Error(`Unable to read ${abs}: file is not valid UTF-8 text`)
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

async function planPatch(cwd: string, patchText: string): Promise<Planned[]> {
  if (!patchText?.trim()) throw new Error("patchText is required")
  const hunks = parsePatch(patchText)
  if (hunks.length === 0) throw new Error("patch rejected: empty patch")

  const pending = new Map<string, string | null>()
  const planned: Planned[] = []

  const currentContent = async (abs: string): Promise<string | null> => {
    const key = fileKey(abs)
    if (pending.has(key)) return pending.get(key) ?? null
    return await readTextFile(abs)
  }

  for (const hunk of hunks) {
    const abs = resolveTarget(cwd, hunk.path)
    const key = fileKey(abs)

    if (hunk.type === "add") {
      const after = stripBom(hunk.contents).text
      planned.push({ type: "add", abs, content: hunk.contents, before: "", after, status: "added" })
      pending.set(key, hunk.contents)
      continue
    }

    if (hunk.type === "delete") {
      const existing = await currentContent(abs)
      if (existing === null) {
        throw new Error(`patch verification failed: Failed to delete ${abs}: file does not exist`)
      }
      planned.push({
        type: "delete",
        abs,
        before: stripBom(existing).text,
        after: "",
        status: "deleted",
      })
      pending.set(key, null)
      continue
    }

    const existing = await currentContent(abs)
    if (existing === null) {
      throw new Error(`patch verification failed: Failed to read file to update ${abs}: file does not exist`)
    }

    let updated: string
    try {
      updated = applyUpdate(existing, hunk.path, hunk.chunks)
    } catch (error) {
      throw new Error(`patch verification failed: ${errorMessage(error)}`)
    }

    const moveAbs = hunk.movePath ? resolveTarget(cwd, hunk.movePath) : undefined
    planned.push({
      type: "update",
      abs,
      moveAbs,
      content: updated,
      before: stripBom(existing).text,
      after: stripBom(updated).text,
      status: "modified",
    })

    if (moveAbs && fileKey(moveAbs) !== key) {
      pending.set(key, null)
      pending.set(fileKey(moveAbs), updated)
    } else {
      pending.set(key, updated)
    }
  }

  return planned
}

async function applyPlanned(planned: Planned[]): Promise<void> {
  for (const item of planned) {
    try {
      if (item.type === "add") {
        await mkdir(path.dirname(item.abs), { recursive: true })
        await writeFile(item.abs, item.content, "utf8")
        continue
      }
      if (item.type === "delete") {
        await unlink(item.abs)
        continue
      }
      if (item.moveAbs && fileKey(item.moveAbs) !== fileKey(item.abs)) {
        await mkdir(path.dirname(item.moveAbs), { recursive: true })
        await writeFile(item.moveAbs, item.content, "utf8")
        await unlink(item.abs)
      } else if (item.moveAbs && item.moveAbs !== item.abs) {
        // Case-only rename on a case-insensitive filesystem.
        const tmp = `${item.abs}.apply-patch-tmp`
        await writeFile(tmp, item.content, "utf8")
        await unlink(item.abs)
        await rename(tmp, item.moveAbs)
      } else {
        await writeFile(item.abs, item.content, "utf8")
      }
    } catch (error) {
      throw new Error(`Failed to apply patch at ${item.abs}: ${errorMessage(error)}`)
    }
  }
}

function buildFilesMetadata(planned: Planned[]) {
  return planned.map((item) => {
    const file = item.type === "update" && item.moveAbs ? item.moveAbs : item.abs
    const diff = unifiedDiff(item.before, item.after)
    return {
      file,
      status: item.status,
      additions: diff.additions,
      deletions: diff.deletions,
      patch: diff.patch,
    }
  })
}

/* ------------------------------ plugin ------------------------------ */

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

async function resolveCwd(ctx: Plugin.Context, sessionID: SessionID): Promise<string> {
  try {
    const response: unknown = await ctx.session.get({ sessionID })
    const info =
      response && typeof response === "object" && "data" in response
        ? (response as { data?: { location?: { directory?: string } } }).data
        : (response as { location?: { directory?: string } } | undefined)
    const directory = info?.location?.directory
    if (typeof directory === "string" && directory.length > 0) return directory
  } catch {
    /* fall back to the plugin's location */
  }
  return ctx.location?.directory ?? process.cwd()
}

const plugin = {
  id: "apply-patch",
  async setup(ctx: Plugin.Context) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description: DESCRIPTION,
        input: {
          type: "object",
          properties: {
            patchText: {
              type: "string",
              description: "The full patch text describing add, update, and delete operations",
            },
          },
          required: ["patchText"],
          additionalProperties: false,
        },
        freeform: { type: "lark", grammar: GRAMMAR },
        options: {
          permission: "edit",
          // Direct tool, like the built-in edit/write/patch tools: DeepSeek and
          // other non-GPT models call it by name, not from inside Code Mode.
          codemode: false,
        },
        execute: async (rawInput, context) => {
          const input: { patchText?: unknown } =
            typeof rawInput === "string"
              ? { patchText: rawInput }
              : rawInput && typeof rawInput === "object"
                ? (rawInput as { patchText?: unknown })
                : {}
          const patchText = typeof input.patchText === "string" ? input.patchText : ""
          const cwd = await resolveCwd(ctx, context.sessionID)
          const planned = await planPatch(cwd, patchText)
          const files = buildFilesMetadata(planned)

          const targets: string[] = []
          for (const item of planned) {
            targets.push(item.abs)
            if (item.type === "update" && item.moveAbs) targets.push(item.moveAbs)
          }
          const uniqueTargets = [...new Set(targets)]
          const resources = [...new Set(uniqueTargets.map((target) => permissionResource(cwd, target)))]
          const filepath = uniqueTargets.join(", ")
          const diff = files.map((f) => `${f.patch}`).join("")

          const permission = ctx.permission as Plugin.Context["permission"] | undefined
          if (permission && typeof permission.assert === "function") {
            await permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              action: "edit",
              resources,
              save: resources,
              metadata: { filepath, diff, files },
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })
          }

          if (context.signal?.aborted) throw new Error("Patch cancelled before applying")
          await applyPlanned(planned)

          const summary = files.map((f) => {
            const tag = f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"
            return `${tag} ${f.file}`
          })
          return {
            content: ["Success. Updated the following files:", ...summary].join("\n"),
            metadata: { files },
          }
        },
      })
    })
  },
} satisfies Plugin.Plugin

export default plugin
