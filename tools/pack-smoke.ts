#!/usr/bin/env bun
/**
 * tools/pack-smoke.ts — `npm pack` + install smoke test (needs the npm registry).
 *
 * Packs the plugin into a tarball, installs that tarball into a temporary
 * consumer project, imports the package by its published name and checks that
 * the default export is the `apply-patch` plugin. It also asserts the shipped
 * payload: `src/index.ts` is present and dev-only trees (`test`, `tools`,
 * `.github`, `dist`) are absent. Temporary files live under the OS temp
 * directory and are removed in `finally`; nothing is written to the repository.
 */
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url))
const PACKAGE_NAME = "opencode-apply-patch"
const EXPECTED_PLUGIN_ID = "apply-patch"
const NPM = process.platform === "win32" ? "npm.cmd" : "npm"

interface CommandResult {
  readonly rc: number
  readonly output: string
}

/** Windows `.cmd` shims need the command interpreter; everything else spawns directly. */
function spawnArgs(command: readonly string[]): string[] {
  const [program] = command
  if (process.platform !== "win32" || program === undefined || !program.endsWith(".cmd")) return [...command]
  return [process.env.ComSpec ?? "cmd.exe", "/c", ...command]
}

function run(command: readonly string[], cwd: string): CommandResult {
  const result = Bun.spawnSync(spawnArgs(command), { cwd, stdout: "pipe", stderr: "pipe" })
  return { rc: result.exitCode ?? 1, output: `${result.stdout.toString()}${result.stderr.toString()}`.trim() }
}

function fail(step: string, result: CommandResult): never {
  throw new Error(`${step} failed (rc=${result.rc}):\n${result.output}`)
}

async function pack(destination: string): Promise<string> {
  const result = run([NPM, "pack", "--pack-destination", destination], PACKAGE_ROOT)
  if (result.rc !== 0) fail("npm pack", result)
  const tarball = (await readdir(destination)).find((name) => name.endsWith(".tgz"))
  if (tarball === undefined) throw new Error(`npm pack produced no tarball in ${destination}`)
  return path.join(destination, tarball)
}

async function installAndImport(tarball: string, consumer: string): Promise<void> {
  const manifest = { name: "pack-smoke", private: true, type: "module" }
  await writeFile(path.join(consumer, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  const installed = run([NPM, "install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], consumer)
  if (installed.rc !== 0) fail("npm install", installed)
  const probe = path.join(consumer, "probe.mjs")
  await writeFile(
    probe,
    [
      `import plugin from ${JSON.stringify(PACKAGE_NAME)}`,
      `if (plugin?.id !== ${JSON.stringify(EXPECTED_PLUGIN_ID)} || typeof plugin.setup !== "function") {`,
      '  console.error("unexpected plugin export: " + JSON.stringify(plugin))',
      "  process.exit(1)",
      "}",
      'console.log("pack-smoke: plugin id=" + plugin.id)',
      "",
    ].join("\n"),
  )
  const probeResult = run([process.execPath, probe], consumer)
  if (probeResult.rc !== 0) fail("package import", probeResult)
  console.log(probeResult.output)
}

/** The installed tree must carry the TS entry and no dev-only payload. */
function checkPayload(consumer: string): void {
  const installed = path.join(consumer, "node_modules", PACKAGE_NAME)
  for (const required of ["src/index.ts", "README.md", "LICENSE", "package.json"]) {
    if (!existsSync(path.join(installed, required))) throw new Error(`tarball is missing ${required}`)
  }
  for (const forbidden of ["src/index.d.ts", "dist", "test", "tools", ".github", "tsconfig.json", "biome.json"]) {
    if (existsSync(path.join(installed, forbidden))) throw new Error(`tarball ships dev-only path ${forbidden}`)
  }
  console.log("pack-smoke: payload OK (src/index.ts only, no dev-only files)")
}

async function main(): Promise<number> {
  const temp = await mkdtemp(path.join(os.tmpdir(), "apply-patch-pack-smoke-"))
  try {
    const destination = path.join(temp, "pack")
    const consumer = path.join(temp, "consumer")
    await mkdir(destination)
    await mkdir(consumer)
    const tarball = await pack(destination)
    await installAndImport(tarball, consumer)
    checkPayload(consumer)
    console.log(`pack-smoke: OK (${path.basename(tarball)})`)
    return 0
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
}

try {
  process.exit(await main())
} catch (error) {
  console.error(`pack-smoke: FAIL — ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
