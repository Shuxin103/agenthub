# AgentHub — Unified Local Manager for MCP Servers, Skills & Global Rules

**English** | [简体中文](./README.zh-CN.md)

A full-stack TypeScript desktop application (**Electron + React 19 + Tailwind CSS + SQLite**) for centrally managing **Skills**, **MCP servers**, and **global instruction files (`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`)** across AI coding agents—with atomic two-level symlink upgrades, one-click rollback, GitHub discovery, and encrypted cross-device backup.

> **Download**: Prebuilt installers for **macOS (Apple Silicon)**, **Windows (x64)**, and **Linux (x64)** are available on the [Releases page](https://github.com/Shuxin103/agenthub/releases/latest).

---

## Key Features

1. **25 Built-in AI Agents + Custom Agents**:
   - **AI IDEs**: Cursor, Windsurf, Antigravity, Trae / Trae CN, Kiro, Zed, Qoder
   - **IDE Extensions**: VS Code / Copilot, Cline, Roo Code, Kilo Code, Continue, Augment Code, Amazon Q Developer
   - **CLI Agents**: Claude Code, OpenAI Codex CLI, Gemini CLI, OpenCode, Goose, Amp, Qwen Code / Kimi CLI
   - **Desktop Apps**: Claude Desktop, Cherry Studio, LM Studio
   - **Open Standard**: Universal Skills (`~/.agents/skills`)
2. **Zero-Intrusion Opt-in & Explicit Permission Guard**:
   - On first launch, AgentHub only scans installed tools in read-only mode. You explicitly choose which agents to manage for **Skills**, **MCP**, and **Global Rules**, and optionally adopt existing assets.
   - A backend permission guard strictly blocks any write operation targeting an unauthorized agent.
   - When disabling management while keeping assets, Skills and Global Rules are materialized as standalone copies, and managed MCP servers remain pinned at their current version.
3. **Atomic Two-Level Symlinks & Instant Rollback**:
   - Every installed version is stored immutably under `~/.agenthub/store/`, `~/.agenthub/active/` points to the active version, and each agent's symlink points to `active/`.
   - Check updates → preview commit history & `SKILL.md` diff → local dirty-edit protection → atomic symlink switch syncs all agents instantly → roll back to any kept version at any time.
4. **Full Skill Directory Integrity & Upstream Tracking**:
   - Directory-level symlinks preserve relative paths (`scripts/`, `references/`, `assets/`), validate `SKILL.md` frontmatter, auto-fix `chmod +x` on scripts, optionally install private dependencies (`npm` / `uv`), and support Copy-Sync fallback on platforms where symlinks are restricted.
   - Adopted local skills can be bound to Git/GitHub upstream sources while keeping their original snapshot for rollback.
5. **Lossless Multi-Format MCP Patcher & OS Keychain Encryption**:
   - Automatically adapts to JSON, JSONC, TOML, YAML, and agent-specific MCP schemas; backs up configs before every write while preserving comments and user-defined entries.
   - Sensitive environment variables are encrypted via Electron `safeStorage` (macOS Keychain / Windows DPAPI / Linux Secret Service).
   - `npm` / `PyPI` local MCP servers can run in isolated versioned runtimes with update checks and rollback; remote HTTP/SSE servers and custom commands are managed as external configs.
6. **Global Rules Center (`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`)**:
   - Built-in global `CLAUDE.md`, `AGENTS.md`, and `GEMINI.md` templates with shared symlink distribution across multiple agents (`~/.agenthub/active/rules/*.md`), one-click import from disk, and automatic versioned snapshots with rollback.
7. **GitHub Discovery, Batch Source Alignment & Flexible Install (Skills & MCP)**:
   - **GitHub Skills Search**: Search by Skill keyword (GitHub Code Search), repository keyword, or direct `owner/repo` URL, preview `SKILL.md` inline, and install/distribute to selected agents in one click.
   - **Batch Local Skills ↔ GitHub Source Alignment**: Automatically matches local skills missing an upstream URL (via directory name, `.git`, metadata, and known repo indexes), previews confidence scores, and batch-links update sources so future upgrades are one click away.
   - **GitHub MCP Search & Auto-Inspection**: Searches MCP repositories or inspects a pasted GitHub URL directly—automatically extracting `mcpServers` JSON/JSONC blocks from `README.md`, root `package.json` / `pyproject.toml`, and monorepo sub-packages. Detects stdio (`npx`/`uvx`/custom), remote HTTP/SSE endpoints, headers, and secret env placeholders; supports managed isolated install, external install, or prefilling the form for fine-tuning.
8. **Local Skills Deduplication & Source-Level Sharing**:
   - **One-Click Deduplication**: Scans all managed Skills for 100% identical content, same GitHub/Git upstream with version diffs, or same base name with different content. Merges identical copies into a single shared store directory, atomically repoints all agent symlinks (keeping each agent's original folder name), and automatically inherits GitHub upstream links.
   - **Deduplicated Takeover at Source**: When adopting unmanaged assets across agents, separate physical copies with identical content are automatically merged into one shared Skill instead of creating duplicated `codex-*` / `opencode-*` entries.
9. **On-Demand Doctor Health Check, Batch Management & Monthly Auto-Backup**:
   - Run health checks on demand (broken symlinks, empty directories, nested `SKILL.md` packs, locale-stable dirty edits, missing secrets, and local runtimes) with one-click repair, batch deletion of backup snapshots (cleaning disk folders safely) and audit logs, plus `agenthub.lock.json` export.
   - Multi-select batch operations across **Skills** (batch distribute / delete / same-repo cached batch upgrade) and **MCP** (batch distribute to multiple agents / batch delete).
   - Supports **Monthly Automatic Full Backups** (archives `db.sqlite`, `settings.json`, and `store/` into a compressed `.tar.gz` every 30 days, keeping the latest 3 monthly archives) and configurable version retention (setting `keepVersionHistory = 1` automatically deletes old Skill & managed MCP versions once an upgrade succeeds).

---

## Architecture & Design Specification

- Full 0-to-1 engineering & product specification (Chinese): [docs/agenthub_design_spec.md](./docs/agenthub_design_spec.md)

---

## Adopting & Restoring Existing Assets

In the **Agents** page, **Scan & Adopt Existing Assets** lists each discovered entry alongside its real resolved path. When multiple agents point to the same physical Skill directory, adopting merges them onto a single managed copy. Symlinked shared MCP config files can be individually confirmed in the preview.

When turning off management for an agent, you can choose **Restore Pre-Adoption State**: AgentHub verifies and restores original files, symlinks, or MCP config entries and reports a detailed checklist (flagging any post-adoption manual edits or missing backups for manual review).

## External MCP Updates

On the **MCP** page, check updates manually or enable daily checks while running. Updates are only applied when you click **Upgrade in Original Mode**: recognized `npx` / `uvx` launchers update their version specifier, traceable global `npm` packages or `pip` virtual environments upgrade in place, and unknown local commands or remote services remain untouched.

## Project Workspaces

Import any local project directory to manage project-scoped Skills, `AGENTS.md`, `CLAUDE.md`, and docs. Browse files recursively, preview UTF-8 text, reveal in Finder/Explorer, move folders between imported projects, and link selected rules or skills to Codex and Claude Code inside the same project.

You can also bind a Git upstream to a workspace, inspect upstream diffs, cherry-pick files to update, and resolve local edits safely with automatic pre-change backups.

## Automatic Backups & Cross-Device Sync

- **Automatic Snapshots**: Stored in `~/.agenthub/backups/` by default (customizable under **Settings → Automatic Snapshots**).
- **Encrypted Cross-Device Backup & Restore**: Under **Settings → GitHub Sync & Local Backup**, export an encrypted backup bundle or push snapshots to a private Git repository (`agenthub-backup` branch) protected by your passphrase. Optional **Selective Encryption** stores plain Skill text in readable paths while keeping MCP configs, SQLite database, and detected credentials encrypted.
- **Appearance**: Switch between Light, Dark, or System theme under **Settings → Appearance**.

---

## Installation (Prebuilt Binaries)

Download the latest release from [Releases](https://github.com/Shuxin103/agenthub/releases/latest):

- **macOS (Apple Silicon)**: Open `AgentHub-<version>-arm64.dmg` and drag `AgentHub.app` to `Applications`. Since builds are not Apple-notarized, if Gatekeeper warns on first launch, run:
  ```bash
  xattr -cr /Applications/AgentHub.app
  ```
- **Windows (x64)**: Run `AgentHub.Setup.<version>.exe`. For directory symlinks, enable Windows Developer Mode (or use the built-in Copy-Sync mode).
- **Linux (x64)**:
  ```bash
  chmod +x AgentHub-<version>.AppImage
  ./AgentHub-<version>.AppImage
  ```

---

## Development & Building from Source

```bash
# Install dependencies
npm install

# Run core engine test suite (Vitest)
npm test

# Build and start desktop app
npm start

# Package macOS app directory (release/mac-arm64/AgentHub.app)
npm run package:mac

# Package macOS DMG installer
npm run package:dmg

# Package Windows (NSIS) / Linux (AppImage)
npx electron-builder --win nsis --x64
npx electron-builder --linux AppImage --x64
```

## License

MIT
