# Care Edition Maintainer Handbook (Sync, Nightly, Release & Governance)

> **For AI coding agents & maintainers:** Read this handbook before modifying sync workflows, merging upstream releases, adding database migrations, or changing branding/update metadata in this repository.

## 1. Repository Identity & Upstream Strategy

| Item                  | Current Setup                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canonical repository  | [`coinine/t3code-care`](https://github.com/coinine/t3code-care) — Public, **standalone repository (`fork: false`)**, default branch `custom`, Issues enabled                                      |
| Sole upstream source  | [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) **official stable Releases only** (`vX.Y.Z`, non-draft, non-prerelease). Official `v*-nightly.*` pre-releases are intentionally ignored |
| Legacy fork backup    | `coinine/t3code-care-fork-backup` (archived, workflows disabled; safe to delete anytime)                                                                                                          |
| Active GitHub Actions | Only `Care nightly build` (`.github/workflows/care-nightly.yml`) and `Care desktop release` (`.github/workflows/care-release.yml`); all unrelated upstream workflows remain disabled              |
| Branch protection     | GitHub Ruleset protecting `main`, `custom`, and `integration` against deletion and non-fast-forward force pushes                                                                                  |

- **Contributing back to `pingdotgg/t3code`:** Because this is a standalone repository (`fork: false`), cross-repo PRs to upstream cannot be opened directly from here. Keep a clean personal fork of `pingdotgg/t3code` and `git cherry-pick` general bug fixes onto upstream `main` to open PRs there.

## 2. Branch Architecture

| Branch        | Role                                                                                                                         | Automation Policy                                                         |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `main`        | Exact fast-forward mirror of the latest official `pingdotgg/t3code` stable Release (`vX.Y.Z`)                                | Fast-forward only; rejects divergence or downgrade                        |
| `custom`      | Default branch & Care custom feature development                                                                             | **Strictly read-only** to automation (never auto-written or force-pushed) |
| `integration` | Long-running branch merging `custom` + `main` (preserves two-parent merge history so resolved conflicts are never re-fought) | Automated merge; pauses Nightly on conflict                               |
| `feat/*`      | Independent feature branches (e.g., `feat/sub2api-chat-completions`)                                                         | Untouched by automation                                                   |

Local Git remotes convention:

- `origin` → `coinine/t3code-care`
- `upstream` → `https://github.com/pingdotgg/t3code.git`

## 3. Care Customizations & Non-Negotiable Invariants

When resolving future upstream release merges (`v0.1.18+`), preserve all Care features and invariants:

1. **Core Care features on `custom`:**
   - **Universal Swarm:** Multi-provider swarm orchestration, activity tracking, and timeline UI.
   - **Quota Protection & 5h Auto-Warmup:** Account-level quota gates, cooldown recovery, subscription/quota overview, and automatic 5-hour quota window warmup.
   - **Relay / Sub2API Provider:** First-class Sub2API provider integration, usage probing, and configuration UI.
   - **Auth Recovery & Antigravity Preflight Fallback:** Auth expiry recovery and Antigravity preflight fallback handling.
   - **Workspace & Composer UX:** Compact quota pills, full-width bottom context bar, sidebar collapse/manual ordering/drag feedback, recent chats, and side-chat cleanup.
2. **Isolated Care Database Migrations (DO NOT break):**
   - Never append Care migrations into upstream `apps/server/src/persistence/Migrations.ts` (upstream checks migration IDs & names strictly and continuously adds `165+`).
   - All Care-specific SQLite tables (`SwarmActivity`, `QuotaProtection`, and any future Care tables) must live in `apps/server/src/persistence/CareMigrations.ts` and `apps/server/src/persistence/CareMigrations/`, tracked in the independent `care_sql_migrations` ledger.
3. **Self-Adapting Desktop Updater:**
   - `apps/desktop/src/updates/careReleases.ts`, `apps/desktop/src/updates/CareDesktopUpdates.ts`, and `apps/desktop/vite.config.ts` support both `-nightly.YYYYMMDD.N` and `-care.N` channels and default to `coinine/t3code-care`.
   - CI injects `T3CODE_DESKTOP_UPDATE_REPOSITORY=${{ github.repository }}` at build time so downstream forks work without source edits.

## 4. Automated Nightly Pipeline (`.github/workflows/care-nightly.yml`)

- **Triggers:**
  - Hourly at minute `:17` UTC (`17 * * * *`, avoiding `:00` GitHub Actions load spikes; naturally covers 09:17 & 21:17 UTC+8).
  - Push to `custom`.
  - Manual `workflow_dispatch` with optional `force`, `build_windows` (default `true`), and `mac_runner` (default `macos-26`, required for Xcode 26 / Apple Speech SDK).
- **Idempotent Skip:** Skips `check`, `mac`, `wsl`, `windows`, and `publish` whenever the latest published Nightly already matches `(custom_sha, upstream_sha, integration_sha, upstream_tag)` and has complete macOS (`.dmg` + `.sha256`) and Windows (`.exe` + `.sha256`) assets.
- **Artifacts & Verification:**
  - Builds real SemVer Nightly (`<upstream>-nightly.<YYYYMMDD>.<run_number>`) Apple Silicon (`arm64`) `.dmg` + `.sha256` and Windows (`x64`, bundling WSL Linux x64 runtime) `.exe` + `.sha256` on every build by default.
  - Runs macOS `hdiutil verify`, `Info.plist` version verification, `lipo -archs` (`arm64`) verification, `scripts/smoke-desktop-app.ts` launch test, and Linux WSL CLI archive smoke test before publishing a GitHub Pre-release (`prerelease: true`, `make_latest: false`).
- **Conflict Handling SOP:**
  - On merge conflict in `integration`, CI aborts the merge, keeps `main` mirrored and `custom` untouched, pauses Nightly publication (retaining the previous working Nightly), and creates/updates a single deduplicated `nightly-conflict` Issue.
  - Resolve conflicts manually on `integration` (or `custom` + fast-forward `integration`) **preserving two-parent merge commits — never squash** — then push to `integration`. The next run auto-closes the conflict Issue and resumes Nightly builds:
    ```bash
    git fetch origin integration custom main
    git checkout -B fix/integration-merge origin/integration
    git merge origin/custom
    git merge origin/main
    # Resolve conflicts, run targeted tests + vp run check:changed, commit
    git push origin HEAD:integration
    ```

## 5. Promoting a Nightly to a Stable Release (`.github/workflows/care-release.yml`)

Run **Actions → Care desktop release → Run workflow**:

- `mode`: `release` (default) promotes a verified Nightly to a Stable Release (`prerelease: false`, `make_latest: true`); use `test` for dry-run verification without publishing.
- `nightly_tag`: leave empty to auto-select the latest published Nightly.
- `release_tag`: leave empty to auto-increment `v<upstream>-care.<N>`.
- `build_windows`: default `true` (builds Windows x64 NSIS `.exe` with embedded WSL runtime alongside macOS ARM64 `.dmg`).

The workflow verifies that the Nightly's exact `integration` commit contains both `custom` and the official upstream release, runs the verification suite, compiles and verifies the stable macOS ARM64 and Windows x64 installers, creates the immutable `v<upstream>-care.<N>` tag, and publishes the GitHub Release.

## 6. Repository Secrets & Signing Configuration

All secrets are configured under **Repository secrets** (not Environment or Organization secrets) at `coinine/t3code-care → Settings → Secrets and variables → Actions`:

| Secret                                                | Status                                                                  | Purpose & Configuration                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CARE_P12`, `CARE_P12_PASSWORD`, `CARE_SIGN_IDENTITY` | Configured                                                              | Persistent 10-year local macOS code-signing cert (`CN=T3 Code Care Local Signing, O=coinine`, valid `2026-12-22`–`2036-12-19`, SHA-1 `F00724393AC25DE250938E658963E29686C67644`). First launch requires macOS **System Settings → Privacy & Security → Open Anyway** once; subsequent upgrades preserve permissions because the identity is stable. |
| `SYNC_TOKEN`                                          | Recommended (configure before next upstream release touching workflows) | Fine-grained PAT scoped strictly to `coinine/t3code-care` with `Contents: Read and write`, `Workflows: Read and write`, and `Issues: Read and write`. Required because default `GITHUB_TOKEN` cannot push commits that modify `.github/workflows/*`. Falls back to `GITHUB_TOKEN` when unset.                                                       |

## 7. License & Trademark Compliance Rules

- Source code is governed by [`LICENSE`](../../LICENSE) (MIT License, Copyright © 2026 T3 Tools Inc.).
- [`TRADEMARK.md`](../../TRADEMARK.md) reserves `T3 Code`, `T3 Connect`, `T3 Tools`, logos/icons, and `t3.codes`.
- **Rules to preserve on every merge:**
  - Keep GitHub repository Homepage cleared (never point back to `https://t3.codes`).
  - Keep the prominent bilingual unofficial-derivative disclaimer in [`README.md`](../../README.md) and in release notes generated by `.github/scripts/care-nightly.cjs` / `.github/scripts/care-release.cjs`.
  - Use `Care Edition (Unofficial)` in release titles rather than upstream official titles.
  - Before broad public redistribution, replace remaining desktop `productName` (`apps/desktop/package.json`), app icons (`assets/`), and installer prefixes with a dedicated independent brand.
