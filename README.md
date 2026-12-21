<a id="readme-top"></a>

[![npm version][npm-shield]][npm-url]
[![npm downloads][downloads-shield]][npm-url]
[![CI][ci-shield]][ci-url]
[![License][license-shield]][license-url]
[![OpenCode V2][opencode-shield]][opencode-url]

# opencode-apply-patch

An [OpenCode V2](https://opencode.ai/docs/) plugin that registers an **`apply_patch`** tool — the Codex / DeepSeek Harness style `*** Begin Patch ... *** End Patch` file editor — for **every** model, including DeepSeek.

## Why

OpenCode 2.6.x ships a built-in `patch` tool, but it is only exposed to models whose `id` or `modelID` contains `gpt-` (and not `oss` / `gpt-4`). DeepSeek and other non-GPT models get only `edit` and `write`.

`apply_patch` restores multi-file patching for those models:

- one tool call can **add, update, move and delete** several files, with several `@@` hunks per file;
- the whole patch is **verified before anything is written** — a rejected patch changes nothing;
- hunks match existing lines in order: exact, ignoring trailing whitespace, ignoring surrounding whitespace, then after normalizing typographic quotes, dashes and spaces;
- **UTF-8 BOM and CRLF** line endings are preserved; files are read and written as UTF-8 (`fatal` decoding rejects binary/non-UTF-8 files);
- permissions go through OpenCode's normal `edit` action (`ctx.permission.assert`), including external-directory prompts;
- the result carries `metadata.files` (`file`, `status`, `additions`, `deletions`, unified `patch`) so the UI diff card and `/undo` snapshots work like with built-in tools;
- zero runtime dependencies, single entry file.

## Install

```sh
npm install opencode-apply-patch
```

Then add it to `opencode.jsonc` (OpenCode also installs package plugins named in `plugins` automatically):

```jsonc
{
  "plugins": ["opencode-apply-patch"]
}
```

From a local checkout (this repository):

```jsonc
{
  "plugins": ["E:/projects/ai/opencode-apply-patch"]
}
```

OpenCode picks plugins up live; no restart is required. The tool is visible to new requests in sessions using any model — for GPT models both the built-in `patch` and `apply_patch` are listed.

## Format

```text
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
```

- `*** Add File: <path>` — every following content line must start with `+` (a lone `+` adds an empty line).
- `*** Delete File: <path>` — no body lines.
- `*** Update File: <path>` — optional `*** Move to: <new path>`, then one or more hunks:
  - `@@` or `@@ <context>` — start a hunk; `<context>` locates it by a line of existing text;
  - lines start with a space (unchanged context), `-` (removed) or `+` (added);
  - an empty line is treated as an empty context line;
  - `*** End of File` anchors the preceding hunk at the end of the file.
- Paths are relative to the session working directory; absolute paths and `~` are accepted.
- A `cat <<'EOF' ... EOF` heredoc wrapper around the patch and a leading `*** Environment ID:` line are tolerated.

The tool uses a freeform Lark grammar, so the model can send the raw patch text without a JSON wrapper (a JSON call with `{ "patchText": "..." }` also works).

## When to use it

Prefer `apply_patch` over separate `edit`/`write` calls when a change spans several files or separated regions, or when you need to move/delete files. For a one-line change in one file, `edit` is simpler.

## Development

The package ships TypeScript directly: OpenCode loads `src/index.ts` through the `exports` map, so there is no build step.

```sh
npm ci
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .
npm test             # bun test ./test/
npm run pack:smoke   # npm pack + install + import smoke
```

Layout:

- `src/index.ts` — plugin, parser, updater, diff metadata (self-contained);
- `test/apply-patch.test.ts` — Bun test suite;
- `tools/pack-smoke.ts` — packs the tarball, installs it into a temp consumer and imports the plugin;
- `.github/workflows/` — CI, commitlint and Release (semantic-release + npm trusted publishing);
- `CONTRIBUTING.md` — commit conventions and release setup.

Releases are automated: merge Conventional Commits to `main`, and the **Release** workflow runs `semantic-release` to publish to npm via OIDC, tag the release and write `CHANGELOG.md`.

## Credits

The patch format and Lark grammar follow OpenCode's built-in `patch` tool and DeepSeek Harness / OpenAI Codex `apply_patch` (MIT). This plugin is an independent implementation for models that do not receive the built-in `patch` tool.

## License

MIT — see [LICENSE](LICENSE).

[npm-shield]: https://img.shields.io/npm/v/opencode-apply-patch?style=for-the-badge
[npm-url]: https://www.npmjs.com/package/opencode-apply-patch
[downloads-shield]: https://img.shields.io/npm/dm/opencode-apply-patch?style=for-the-badge
[ci-shield]: https://img.shields.io/github/actions/workflow/status/OniVe/opencode-apply-patch/ci.yml?branch=main&style=for-the-badge
[ci-url]: https://github.com/OniVe/opencode-apply-patch/actions/workflows/ci.yml
[license-shield]: https://img.shields.io/github/license/OniVe/opencode-apply-patch?style=for-the-badge
[license-url]: https://github.com/OniVe/opencode-apply-patch/blob/main/LICENSE
[opencode-shield]: https://img.shields.io/badge/OpenCode-V2-000000?style=for-the-badge
[opencode-url]: https://opencode.ai/v2/docs/build/plugins
