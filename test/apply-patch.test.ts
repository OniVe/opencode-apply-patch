import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import plugin from "../src/index.ts"

const roots: string[] = []
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})
async function newRoot() {
  const root = await mkdtemp(path.join(tmpdir(), "opencode-apply-patch-"))
  roots.push(root)
  return root
}

const setupPlugin = (ctx: unknown) => plugin.setup(ctx as Parameters<typeof plugin.setup>[0])

async function makeEnv() {
  const root = await newRoot()
  const tools: any[] = []
  const asserts: any[] = []
  let assertImpl: (input: any) => Promise<void> = async (input) => {
    asserts.push(input)
  }
  const ctx = {
    location: { directory: "/definitely/not/the/session/dir" },
    session: { get: async () => ({ data: { location: { directory: root } } }) },
    permission: { assert: async (input: any) => assertImpl(input) },
    tool: {
      transform: async (cb: (editor: { add: (tool: any) => void }) => void) => cb({ add: (tool) => tools.push(tool) }),
    },
  }
  await setupPlugin(ctx)
  const tool = tools[0]
  const run = (patchText: string, extra: Record<string, unknown> = {}) =>
    tool.execute(
      { patchText },
      {
        sessionID: "ses_test",
        agent: "build",
        messageID: "msg_1",
        id: "call_1",
        signal: new AbortController().signal,
        progress: async () => {},
        ...extra,
      },
    )
  const write = async (rel: string, content: string) => {
    const abs = path.join(root, rel)
    await mkdir(path.dirname(abs), { recursive: true })
    await writeFile(abs, content, "utf8")
  }
  const read = (rel: string) => readFile(path.join(root, rel), "utf8")
  const exists = async (rel: string) => {
    try {
      await stat(path.join(root, rel))
      return true
    } catch {
      return false
    }
  }
  return { root, tool, run, write, read, exists, asserts, setAssert: (fn: typeof assertImpl) => (assertImpl = fn) }
}

async function rejects(promise: Promise<unknown>, needle: string) {
  let message = ""
  try {
    await promise
  } catch (error: any) {
    message = String(error?.message ?? error)
  }
  expect(message).toContain(needle)
  return message
}

describe("registration", () => {
  test("registers a direct freeform apply_patch tool with edit permission", async () => {
    const env = await makeEnv()
    expect(env.tool.name).toBe("apply_patch")
    expect(env.tool.freeform?.type).toBe("lark")
    expect(env.tool.freeform?.grammar).toContain("begin_patch")
    expect(env.tool.options?.permission).toBe("edit")
    expect(env.tool.options?.codemode).toBe(false)
    expect(env.tool.input?.required).toContain("patchText")
  })
})

describe("file operations", () => {
  test("add file creates nested directories and diff metadata", async () => {
    const env = await makeEnv()
    const res = await env.run(`*** Begin Patch
*** Add File: a/b/hello.txt
+hi
+
+there
*** End Patch`)
    expect(await env.read("a/b/hello.txt")).toBe("hi\n\nthere\n")
    expect(res.content).toStartWith("Success. Updated the following files:")
    expect(res.content).toContain("A ")
    expect(res.content).toContain("hello.txt")
    expect(res.metadata.files).toHaveLength(1)
    const file = res.metadata.files[0]
    expect(file.status).toBe("added")
    expect(file.additions).toBe(3)
    expect(file.deletions).toBe(0)
    expect(file.patch).toStartWith("@@ -0,0 +1,3 @@")
    expect(env.asserts).toHaveLength(1)
    expect(env.asserts[0].action).toBe("edit")
    expect(env.asserts[0].resources).toEqual(["a/b/hello.txt"])
    expect(env.asserts[0].metadata.files).toHaveLength(1)
  })

  test("update file with context and diff counts", async () => {
    const env = await makeEnv()
    await env.write("f.txt", "one\ntwo\nthree\nfour\nfive\n")
    const res = await env.run(`*** Begin Patch
*** Update File: f.txt
@@
 one
 two
-three
+THREE
 four
*** End Patch`)
    expect(await env.read("f.txt")).toBe("one\ntwo\nTHREE\nfour\nfive\n")
    expect(res.metadata.files[0].status).toBe("modified")
    expect(res.metadata.files[0].additions).toBe(1)
    expect(res.metadata.files[0].deletions).toBe(1)
    expect(res.metadata.files[0].patch).toContain("-three")
    expect(res.metadata.files[0].patch).toContain("+THREE")
  })

  test("multi-hunk update with @@ context and blank context lines", async () => {
    const env = await makeEnv()
    await env.write("code.py", "def foo():\n    a = 1\n\n    return a\n\ndef bar():\n    b = 2\n    return b\n")
    const res = await env.run(`*** Begin Patch
*** Update File: code.py
@@ def foo():
     a = 1
 
-    return a
+    return a + 0
@@ def bar():
-    b = 2
+    b = 22
     return b
*** End Patch`)
    expect(await env.read("code.py")).toBe(
      "def foo():\n    a = 1\n\n    return a + 0\n\ndef bar():\n    b = 22\n    return b\n",
    )
    expect(res.metadata.files[0].additions).toBe(2)
    expect(res.metadata.files[0].deletions).toBe(2)
  })

  test("move with update writes destination and removes source", async () => {
    const env = await makeEnv()
    await env.write("old.txt", "line1\nline2\n")
    const res = await env.run(`*** Begin Patch
*** Update File: old.txt
*** Move to: sub/new.txt
@@
-line1
+LINE1
 line2
*** End Patch`)
    expect(await env.exists("old.txt")).toBe(false)
    expect(await env.read("sub/new.txt")).toBe("LINE1\nline2\n")
    expect(res.metadata.files[0].file.endsWith(path.join("sub", "new.txt"))).toBe(true)
    expect(res.content).toContain("M ")
    expect(res.content).toContain("new.txt")
  })

  test("update+move sends location-relative posix permission resources", async () => {
    const env = await makeEnv()
    await env.write("docs/planning/handoff-2026-12-29.md", "old\n")
    const res = await env.run(`*** Begin Patch
*** Update File: docs/planning/handoff-2026-12-29.md
*** Move to: docs/planning/handoff-2026-12-29-final.md
@@
-old
+new
*** End Patch`)
    expect(await env.exists("docs/planning/handoff-2026-12-29.md")).toBe(false)
    expect(await env.read("docs/planning/handoff-2026-12-29-final.md")).toBe("new\n")
    expect(env.asserts).toHaveLength(1)
    expect(env.asserts[0].resources).toEqual([
      "docs/planning/handoff-2026-12-29.md",
      "docs/planning/handoff-2026-12-29-final.md",
    ])
    expect(env.asserts[0].save).toEqual(env.asserts[0].resources)
    expect(env.asserts[0].metadata.filepath).toContain(path.join(env.root, "docs", "planning", "handoff-2026-12-29.md"))
    expect(env.asserts[0].metadata.filepath).toContain(
      path.join(env.root, "docs", "planning", "handoff-2026-12-29-final.md"),
    )
    expect(res.metadata.files[0].file).toBe(path.join(env.root, "docs", "planning", "handoff-2026-12-29-final.md"))
  })

  test("file outside the session location keeps an absolute permission resource with forward slashes", async () => {
    const env = await makeEnv()
    const external = path.join(await newRoot(), "outside.txt")
    await writeFile(external, "old\n", "utf8")
    const res = await env.run(`*** Begin Patch
*** Update File: ${external}
@@
-old
+new
*** End Patch`)
    expect(await readFile(external, "utf8")).toBe("new\n")
    expect(env.asserts).toHaveLength(1)
    const expected = external.split(path.sep).join("/")
    expect(env.asserts[0].resources).toEqual([expected])
    expect(env.asserts[0].save).toEqual([expected])
    expect(env.asserts[0].metadata.filepath).toContain(external)
    expect(res.metadata.files[0].file).toBe(external)
  })

  test("delete removes file and reports diff metadata", async () => {
    const env = await makeEnv()
    await env.write("gone.txt", "bye\n")
    const res = await env.run(`*** Begin Patch
*** Delete File: gone.txt
*** End Patch`)
    expect(await env.exists("gone.txt")).toBe(false)
    expect(res.metadata.files[0].status).toBe("deleted")
    expect(res.metadata.files[0].deletions).toBe(1)
    expect(res.metadata.files[0].additions).toBe(0)
    expect(env.asserts[0].resources.some((r: string) => r.endsWith("gone.txt"))).toBe(true)
  })

  test("combined patch applies add, update, delete and stays atomic on failure", async () => {
    const env = await makeEnv()
    await env.write("keep.txt", "k1\nk2\n")
    await env.write("del.txt", "d\n")
    const res = await env.run(`*** Begin Patch
*** Add File: new.txt
+n
*** Update File: keep.txt
@@
-k2
+k2b
*** Delete File: del.txt
*** End Patch`)
    expect(await env.read("new.txt")).toBe("n\n")
    expect(await env.read("keep.txt")).toBe("k1\nk2b\n")
    expect(await env.exists("del.txt")).toBe(false)
    expect(res.metadata.files).toHaveLength(3)

    await rejects(
      env.run(`*** Begin Patch
*** Add File: should-not-exist.txt
+x
*** Update File: keep.txt
@@
-this line does not exist
+nope
*** End Patch`),
      "Failed to find expected lines",
    )
    expect(await env.exists("should-not-exist.txt")).toBe(false)
    expect(await env.read("keep.txt")).toBe("k1\nk2b\n")
  })

  test("*** End of File anchors the hunk at EOF and rejects middle matches", async () => {
    const env = await makeEnv()
    await env.write("eof.txt", "a\nb\nend\n")
    await rejects(
      env.run(`*** Begin Patch
*** Update File: eof.txt
@@
-b
+B
*** End of File
*** End Patch`),
      "Failed to find expected lines",
    )
    const res = await env.run(`*** Begin Patch
*** Update File: eof.txt
@@
-a
+A
@@
-b
+B
-end
+END
*** End of File
*** End Patch`)
    expect(await env.read("eof.txt")).toBe("A\nB\nEND\n")
    expect(res.metadata.files[0].additions).toBe(3)
  })

  test("add then update the same file in one patch", async () => {
    const env = await makeEnv()
    await env.run(`*** Begin Patch
*** Add File: chain.txt
+a
+b
*** Update File: chain.txt
@@
-b
+c
*** End Patch`)
    expect(await env.read("chain.txt")).toBe("a\nc\n")
  })
})

describe("matching and encoding", () => {
  test("trailing whitespace and typographic quotes are tolerated", async () => {
    const env = await makeEnv()
    await env.write("q.txt", 'print("Hi")   \nkeep\n')
    await env.run(`*** Begin Patch
*** Update File: q.txt
@@
-print("Hi")
+print("Hello, world!")
 keep
*** End Patch`)
    expect(await env.read("q.txt")).toBe('print("Hello, world!")\nkeep\n')

    await env.write("q2.txt", "it's fine\n")
    await env.run("*** Begin Patch\n*** Update File: q2.txt\n@@\n-it\u2019s fine\n+it is fine\n*** End Patch")
    expect(await env.read("q2.txt")).toBe("it is fine\n")
  })

  test("CRLF line endings are preserved", async () => {
    const env = await makeEnv()
    await env.write("crlf.txt", "a\r\nb\r\nc\r\n")
    await env.run("*** Begin Patch\n*** Update File: crlf.txt\n@@\n-b\n+B\n+c2\n*** End Patch")
    expect(await env.read("crlf.txt")).toBe("a\r\nB\r\nc2\r\nc\r\n")
  })

  test("UTF-8 BOM is preserved", async () => {
    const env = await makeEnv()
    await env.write("bom.txt", "\uFEFFa\nb\n")
    await env.run("*** Begin Patch\n*** Update File: bom.txt\n@@\n-b\n+B\n*** End Patch")
    expect(await env.read("bom.txt")).toBe("\uFEFFa\nB\n")
  })

  test("heredoc wrapper and Environment ID line are accepted", async () => {
    const env = await makeEnv()
    await env.write("h.txt", "x\n")
    await env.run(
      "cat <<'EOF'\n*** Begin Patch\n*** Environment ID: env-123\n*** Update File: h.txt\n@@\n-x\n+y\n*** End Patch\nEOF",
    )
    expect(await env.read("h.txt")).toBe("y\n")
  })
})

describe("errors and permissions", () => {
  test("malformed patches are rejected with clear messages", async () => {
    const env = await makeEnv()
    await env.write("d.txt", "a\n")
    await rejects(env.run(""), "patchText is required")
    await rejects(env.run("hello"), "The first line of the patch must be '*** Begin Patch'")
    await rejects(
      env.run("*** Begin Patch\n*** Add File: a\n+x\n"),
      "The last line of the patch must be '*** End Patch'",
    )
    await rejects(env.run("*** Begin Patch\n*** End Patch"), "patch rejected: empty patch")
    await rejects(env.run("*** Begin Patch\n*** Weird Header\n*** End Patch"), "not a valid hunk header")
    await rejects(env.run("*** Begin Patch\n*** Add File: x.txt\nnope\n*** End Patch"), "Invalid Add File line")
    await rejects(env.run("*** Begin Patch\n*** Delete File: whatever.txt\n*** End Patch"), "Failed to delete")
    await rejects(
      env.run("*** Begin Patch\n*** Update File: missing.txt\n@@\n-a\n+b\n*** End Patch"),
      "Failed to read file to update",
    )
    await rejects(
      env.run("*** Begin Patch\n*** Delete File: d.txt\n+body\n*** End Patch"),
      "Delete hunks do not contain body lines",
    )
    await rejects(env.run("*** Begin Patch\n*** Update File: d.txt\n*** End Patch"), "is empty")
    await rejects(
      env.run("*** Begin Patch\n*** Update File: d.txt\n@@\n-nope\n+x\n*** End Patch"),
      "Failed to find expected lines",
    )
    await rejects(
      env.run("*** Begin Patch\n*** Update File: d.txt\n@@ missing ctx\n-a\n+b\n*** End Patch"),
      "Failed to find context",
    )
    await rejects(
      env.run("*** Begin Patch\n*** Update File: d.txt\n@@\n-a\n+x\n@@\n-a\n+y\n*** End Patch"),
      "Failed to find expected lines",
    )
    expect(await env.read("d.txt")).toBe("a\n")
  })

  test("permission denial leaves files untouched", async () => {
    const env = await makeEnv()
    await env.write("p.txt", "old\n")
    env.setAssert(async () => {
      throw new Error("User rejected permission")
    })
    await rejects(
      env.run("*** Begin Patch\n*** Update File: p.txt\n@@\n-old\n+new\n*** End Patch"),
      "User rejected permission",
    )
    expect(await env.read("p.txt")).toBe("old\n")
  })

  test("failed hunks include the closest lines in the file", async () => {
    const env = await makeEnv()
    await env.write("hint.txt", "alpha\nbeta\ngamma\ndelta\n")
    const message = await rejects(
      env.run(`*** Begin Patch
*** Update File: hint.txt
@@
 alpha
-beta;
+GAMMA
 delta
*** End Patch`),
      "Failed to find expected lines",
    )
    expect(message).toContain("The closest lines in the file:")
    expect(message).toContain("1: alpha")
    expect(message).toContain("2: beta")
    expect(message).toContain("3: gamma")
    expect(await env.read("hint.txt")).toBe("alpha\nbeta\ngamma\ndelta\n")
  })

  test("a single mismatching line falls back to the most similar file line", async () => {
    const env = await makeEnv()
    await env.write("fuzzy.txt", "const total = alpha + beta\nconst answer = 42\nexport { answer }\n")
    const message = await rejects(
      env.run(`*** Begin Patch
*** Update File: fuzzy.txt
@@
-const answer = 43
+const answer = 44
*** End Patch`),
      "Failed to find expected lines",
    )
    expect(message).toContain("The closest lines in the file:")
    expect(message).toContain("2: const answer = 42")
  })

  test("a missing @@ context line includes the closest lines", async () => {
    const env = await makeEnv()
    await env.write("ctx.txt", "function add(a, b) {\n  return a + b\n}\n")
    const message = await rejects(
      env.run(`*** Begin Patch
*** Update File: ctx.txt
@@ function add(a,b) {
-  return a + b
+  return b + a
*** End Patch`),
      "Failed to find context",
    )
    expect(message).toContain("The closest lines in the file:")
    expect(message).toContain("1: function add(a, b) {")
  })

  test("no hint is added when nothing in the file resembles the hunk", async () => {
    const env = await makeEnv()
    await env.write("unrelated.txt", "alpha beta\ngamma delta\n")
    const message = await rejects(
      env.run(`*** Begin Patch
*** Update File: unrelated.txt
@@
-zzzz qqqq xxxx yyyy
+new
*** End Patch`),
      "Failed to find expected lines",
    )
    expect(message).not.toContain("The closest lines in the file:")
  })

  test("works with raw freeform string input and without permission/session services", async () => {
    const root = await newRoot()
    const tools: any[] = []
    await setupPlugin({
      location: { directory: root },
      tool: {
        transform: async (cb: (editor: { add: (tool: any) => void }) => void) => cb({ add: (t) => tools.push(t) }),
      },
    })
    const res = await tools[0].execute("*** Begin Patch\n*** Add File: raw.txt\n+ok\n*** End Patch", {
      sessionID: "s",
      agent: "a",
      messageID: "m",
      id: "c",
      signal: new AbortController().signal,
      progress: async () => {},
    })
    expect(res.content).toContain("raw.txt")
    expect(await readFile(path.join(root, "raw.txt"), "utf8")).toBe("ok\n")
  })
})
