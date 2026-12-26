# Care Edition (Unofficial Derivative)

> [!IMPORTANT]
> **Unofficial Derivative Notice / 非官方衍生声明**
>
> This repository is an **unofficial derivative project** based on the MIT-licensed source code of [pingdotgg/t3code](https://github.com/pingdotgg/t3code). It is **not affiliated with, endorsed by, sponsored by, or maintained by T3 Tools, Inc.**
>
> 本仓库是基于 MIT 协议开源项目 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 源码构建的**非官方衍生版本（Care Edition）**，与 T3 Tools, Inc. 无任何关联，亦未经其官方认可或维护。如需使用官方原版，请访问官方仓库：[github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code)。

---

## Overview / 项目简介

Care Edition tracks upstream official stable releases of [pingdotgg/t3code](https://github.com/pingdotgg/t3code) while maintaining Care-specific productivity and multi-provider enhancements on top of the codebase:

- **Universal Swarm**: Multi-provider swarm orchestration, activity tracking, and timeline UI.
- **Quota Protection & 5h Auto-Warmup**: Account-level quota protection gates, cooldown handling, subscription/quota overview, and automatic 5-hour quota window warmup.
- **Relay / Sub2API Provider**: First-class Sub2API provider support, usage probing, and configuration UI.
- **Auth Recovery & Preflight Fallback**: Improved authentication expiry recovery and Antigravity preflight fallback handling.
- **Workspace & Composer UX**: Compact quota pills, full-width bottom context bar, sidebar collapse/manual ordering/drag feedback, recent chats, and side-chat cleanup.
- **Isolated Database Migrations**: Care-specific SQLite tables live in a dedicated `care_sql_migrations` ledger so future upstream migrations never conflict.

## Downloads / 安装包下载

- **Nightly (Pre-release)** & **Stable Care Releases**: Download directly from this repository's [GitHub Releases](https://github.com/coinine/t3code-care/releases).
- **macOS Apple Silicon (`arm64`)**: Distributed as locally signed `.dmg` installers (not Apple-notarized). On first launch, allow the app once via **System Settings → Privacy & Security → Open Anyway**（「系统设置 → 隐私与安全性 → 仍要打开」）. Because builds use a fixed local signing identity, subsequent upgrades preserve local permissions.

## Branch & Release Automation / 分支与自动发布架构

| Branch        | Purpose                                                                          | Automation                                                                 |
| ------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `main`        | Exact mirror of the latest upstream official stable release (`pingdotgg/t3code`) | Fast-forward only                                                          |
| `custom`      | Care custom feature development (default branch)                                 | Read-only to CI                                                            |
| `integration` | Long-lived merge branch combining `main` + `custom`                              | Auto-merged; pauses Nightly & opens a `nightly-conflict` issue on conflict |

- **Automated Nightly Pre-releases**: Runs hourly (`17 * * * *` UTC) to check for new upstream stable releases, skips builds automatically when nothing changed, compiles production-branded `v<upstream>-care.<N>` macOS ARM64 & Windows x64 installers once, and publishes a GitHub Pre-release after verification and launch smoke tests.
- **Zero-Rebuild Stable Promotion**: Trigger the **Care desktop release** workflow (`mode=release`) to verify SHA-256 digests and promote a Nightly Pre-release directly to a Stable Release in-place without recompiling.
- Full runbook: [docs/operations/care-sync-release.md](./docs/operations/care-sync-release.md).

## Development & Documentation / 开发与文档

- [Development runbook](./docs/operations/00_development.md#first-checkout)
- [Architecture overview](./docs/internals/01_architecture.md)
- [All documentation](./docs/README.md)

## License & Attribution / 开源协议与商标声明

- **Source Code License**: Licensed under the [MIT License](./LICENSE) (`Copyright (c) 2026 T3 Tools Inc.`, with Care modifications under the same MIT License).
- **Trademarks**: The MIT License applies **only to the source code** and grants no rights to T3 Tools, Inc.'s trademarks, names, logos, or icons. See [TRADEMARK.md](./TRADEMARK.md) for the upstream trademark policy. If you publicly redistribute or promote builds derived from this repository, replace any remaining upstream brand assets/names with your own branding and maintain a clear unofficial attribution notice.
