# Upstream Sync, Nightly & Release Promotion Operations

This repository (`coinine/t3code-care`, and any future fork of it) tracks official stable releases of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) while preserving all Care custom features.

## Branch Architecture

| Branch        | Role                                                                                                            | Automation Policy                                  |
| ------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `main`        | Exact fast-forward mirror of the latest official `pingdotgg/t3code` stable Release (`vX.Y.Z`)                   | Fast-forward only; rejects divergence or downgrade |
| `custom`      | Default branch & Care custom feature development                                                                | **Strictly read-only** to automation               |
| `integration` | Long-running branch merging `custom` + `main` (preserves merge history so resolved conflicts are not re-fought) | Automated merge; pauses Nightly on conflict        |
| `feat/*`      | Independent feature branches                                                                                    | Untouched by automation                            |

## Automated Nightly Pipeline (`.github/workflows/care-nightly.yml`)

- **Schedule**:
  - Every hour (`17 * * * *` UTC, off the `:00` peak; naturally covers 09:17 & 21:17 UTC+8): checks for new official `pingdotgg/t3code` stable releases, syncs `main`/`integration`, and skips compilation automatically when unchanged.
  - Push to `custom` and manual `workflow_dispatch` (with optional `force` & `build_windows`).
- **Behavior on conflict**:
  - `main` continues mirroring upstream.
  - `custom` is untouched.
  - The merge on `integration` is aborted, a deduplicated Issue (`nightly-conflict`) + Job Summary is recorded, and Nightly publication pauses (retaining the previous working Nightly).
- **Artifacts**:
  - Primary target: Apple Silicon macOS (`arm64`) `.dmg` + `.sha256`, verified with `hdiutil verify`, `lipo -archs`, `Info.plist` version check, and `scripts/smoke-desktop-app.ts`.
  - Version & GitHub Pre-release tag: `v<upstream>-nightly.<YYYYMMDD>.<run_number>` (`prerelease: true`, `make_latest: false`).
  - Optional Windows x64 installer (`build_windows: true`) is non-blocking for macOS publication.

## Promoting a Nightly to a Stable Release (`.github/workflows/care-release.yml`)

Run **Actions → Care desktop release → Run workflow**:

- `mode`: `release` (default) promotes a tested Nightly to a Stable Release (`prerelease: false`, `make_latest: true`).
- `nightly_tag`: optional Nightly tag (leave empty to automatically promote the latest published Nightly).
- `release_tag`: optional stable Care tag (leave empty to auto-increment `v<upstream>-care.<N>`).
- `build_windows`: optional Windows x64 build (non-blocking for macOS).

The workflow verifies that the Nightly's exact `integration` commit contains both `custom` and the official upstream release, runs the verification test suite, compiles the stable macOS ARM64 installer, verifies it, creates the immutable `v<upstream>-care.<N>` tag, and publishes the GitHub Release.

## Optional Repository Secrets for Long-Term Automation

| Secret                                                | Purpose                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SYNC_TOKEN`                                          | Scoped PAT (or GitHub App token) with `Contents: write` and `Workflows: write`. Required when a future upstream `pingdotgg/t3code` release modifies files under `.github/workflows/*` (GitHub's default `GITHUB_TOKEN` cannot push commits that modify workflow files). |
| `CARE_P12`, `CARE_P12_PASSWORD`, `CARE_SIGN_IDENTITY` | Optional persistent macOS local signing certificate. When omitted, workflows generate an ephemeral local code-signing certificate automatically.                                                                                                                        |

## Isolated Care Database Migrations

Care-specific SQLite migrations (`SwarmActivity`, `QuotaProtection`) live in `apps/server/src/persistence/CareMigrations.ts` and are tracked in `care_sql_migrations`, completely decoupled from upstream `effect_sql_migrations`. Future upstream releases adding new migrations (`165+`) will never collide with Care schema tables.
