# Contributing

## Commit messages

This project uses [Conventional Commits](https://www.conventionalcommits.org/).
The `commitlint` CI job enforces the format, and releases are automated with
[`semantic-release`](https://semantic-release.gitbook.io/) from the commits
merged to `main`.

```
<type>[optional scope]: <description>

[optional body]

[optional footer(s)]
```

| Type                                           | Release                                             |
| ---------------------------------------------- | --------------------------------------------------- |
| `fix:`, `perf:`                                | patch (`0.1.0` → `0.1.1`)                           |
| `feat:`                                        | minor (`0.1.0` → `0.2.0`)                           |
| `feat!:` / `fix!:` / `BREAKING CHANGE:` footer | minor while `< 1.0.0` (see below), major afterwards |
| `chore:`, `ci:`, `docs:`, `refactor:`, `test:` | no release                                          |

While the version is below `1.0.0`, a breaking change bumps the **minor**
version instead of the major one (`release.config.cjs`). Remove that override
when releasing `1.0.0`.

## Releasing

Releases are automated once the repository lives on GitHub:

1. Merge Conventional Commits to `main`.
2. The **Release** workflow runs `semantic-release`, which computes the next
   version, publishes to npm via **trusted publishing (OIDC)** with provenance,
   creates the git tag, and opens a GitHub Release with generated notes.

One-time repository setup (GitHub + npm):

- Create the GitHub repository `OniVe/opencode-apply-patch` and push `main`.
- Add a `RELEASE_TOKEN` secret — a PAT with `Contents: read and write`
  (plus `Issues` / `Pull requests: read and write` if release comments matter).
  `semantic-release` pushes release metadata to `refs/notes/*`, and the Actions
  `GITHUB_TOKEN` is not allowed to write that namespace.
- Create the `release` environment (optionally with required reviewers) — the
  Release workflow uses it to gate publishing.
- On npmjs.com, configure a Trusted Publisher for `opencode-apply-patch`:
  GitHub Actions, repository `OniVe/opencode-apply-patch`, workflow
  `release.yml`, environment `release`.

### First release bootstrap

npm trusted publishing cannot create a package that does not exist yet: the OIDC
exchange answers `404 OIDC token exchange error - package not found`, and a
Trusted Publisher can only be configured once the package exists on npm. Bootstrap
the first version once, then let CI publish every following release:

- **Via CI (granular token):** create a Granular Access Token on npmjs.com
  (Read and write, **Bypass 2FA**), store it as the repository secret
  `NPM_TOKEN`, and run the Release workflow. The workflow passes `NPM_TOKEN`
  to `semantic-release` when the secret exists (`@semantic-release/npm` picks
  it up automatically). After the first publish succeeds, add the Trusted
  Publisher (`npm trust github opencode-apply-patch --file release.yml --repo OniVe/opencode-apply-patch --env release --allow-publish -y`)
  and delete the `NPM_TOKEN` secret; later releases use OIDC only.
- **Local bootstrap:** `npm login && npm publish --access public`, then configure
  the Trusted Publisher with `npm trust github ...` and run the Release workflow.

Do not edit `package.json`'s `version` or tags by hand — `semantic-release`
owns them. Release notes are the source of truth and live on GitHub Releases.

## Local development

The package ships TypeScript directly: OpenCode loads `src/index.ts` from the
`exports` map, so there is no build step.

```sh
npm ci
npm run typecheck    # tsc --noEmit
npm run lint         # biome check .
npm test             # bun test ./test/
npm run pack:smoke   # npm pack + install + import smoke
```

Tests run on [Bun](https://bun.sh); the release tooling needs Node.js 22.14+.
