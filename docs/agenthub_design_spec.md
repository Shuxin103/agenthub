# AgentHub：本地 MCP 与 Skills 统一管理软件（0-1 完整工程设计规格书）

> **文档定位**：本文档为可直接交付 AI 编码助手（如 `/goal` 或自主开发 Agent）从 0 到 1 实现并打包落地的完整工程规格书（PRD + 架构设计 + 全量 Agent 适配注册表 + 数据库 Schema + IPC 协议 + 验收标准）。
> **核心理念**：Single Source of Truth（单一事实源）+ 两级软链接原子切换 + 显式授权纳管（未勾选的 Agent 绝不触碰）+ 非侵入式配置合并。

---

## 1. 产品目标与核心原则

### 1.1 解决什么痛点
1. **资产碎片化**：开发者同时使用多个 AI Agent（Claude Code、Cursor、Antigravity、Codex、Windsurf、Cline 等），每个软件的 Skills 目录和 MCP 配置文件各不相同，重复安装维护成本极高。
2. **升级困难**：手工复制的 Skills 无法感知上游更新，更新后需逐个 Agent 覆盖，容易漏更或覆盖掉本地修改。
3. **配置易破坏**：MCP 配置文件格式五花八门（JSON / JSONC / TOML / YAML），手改极易写坏语法，且密钥明文散落在多处。

### 1.2 六大不可违背的工程铁律
1. **默认零侵入（Opt-in Only）**：首次启动时软件只做只读探测，**绝不**自动写入任何 Agent 目录。只有用户明确勾选「控制 Skills」或「控制 MCP」的 Agent，才允许执行增、删、改、同步操作。
2. **两级软链接架构**：Skills 实体按版本号存入软件托管仓库 `store/`，`active/` 指向当前版本，各 Agent 目录软链接指向 `active/`。升级与回滚只需原子替换 `active/` 指针，全平台毫秒同步。
3. **非侵入式 MCP 配置合并**：绝不软链接覆盖整个 Agent 配置文件，仅针对配置文件中受管的 MCP 条目做精准读写（保留注释与用户手动添加的其他条目）。
4. **完整目录可用性**：Skill 必须以完整目录为单位链接（含 `SKILL.md`、`scripts/`、`references/`、`assets/`），安装/升级后自动修复脚本执行权限与私有依赖，保证在每个 Agent 中开箱即用。
5. **写入前必备份 + 脏改保护**：首次接管本地已有文件必先备份至 `backups/`；升级前校验文件 Hash，若用户本地改动过受管 Skill，必须弹窗确认而非静默覆盖。
6. **Core 与 UI 解耦**：所有文件系统、Git、数据库、配置解析逻辑集中在 Rust Core 层，既驱动桌面 GUI，也支持导出独立 CLI 命令，且每个核心模块具备可自动化测试的沙箱路径注入能力。

---

## 2. 技术栈与项目工程结构

### 2.1 选定技术栈（全栈 TypeScript、易二次开发、稳定打包）
按用户要求将后端切换为 **TypeScript**，固定采用 **Electron + Vite + 全栈 TypeScript** 架构，零双语桥接成本，后续维护和二次开发极度顺滑：

| 层级 | 技术选型 | 理由 |
| :--- | :--- | :--- |
| **桌面壳与系统集成** | **Electron + electron-builder** | 原生托盘、文件选择框、原生密钥存储 `safeStorage`（macOS Keychain / Windows DPAPI），直接产出 `.dmg` / `.app` / `.exe` |
| **后端核心引擎** | **TypeScript (Node.js Main Process)** (`sql.js`, `jsonc-parser`, `yaml`, `@iarna/toml`, `js-yaml`/AST, `diff`) | 100% TypeScript；`jsonc-parser` 与 `yaml` AST 可无损修改配置保留注释；`sql.js` (WASM SQLite) 零 ABI 重编烦恼、跨平台稳定 |
| **本地数据库** | **SQLite**（WASM `sql.js` + 原子写盘持久化） | 零原生编译痛点、标准 SQLite 文件 `~/.agenthub/db.sqlite`、完整支持事务与 DDL |
| **前端 UI** | **React 19 + TypeScript + Vite + Tailwind CSS + Zustand + Lucide Icons** | 现代简洁桌面 UI，类型与后端 IPC 共享同一套 `shared/types.ts` |
| **测试框架** | **Vitest** | 毫秒级运行 Core 沙箱集成测试（软链接、原子切换、脏改保护、多格式 MCP 合并） |

### 2.2 仓库目录结构

```text
agenthub/
├── package.json
├── tsconfig.json
├── vite.config.ts
├── src/                                 # React 前端
│   ├── main.tsx
│   ├── App.tsx
│   ├── stores/                          # Zustand 状态管理
│   │   ├── useAgentStore.ts             # Agent 探测与纳管开关状态
│   │   ├── useAssetStore.ts             # Skills / MCP 列表与更新状态
│   │   └── useUiStore.ts                # 引导流程、弹窗、Toast
│   ├── api/                             # Tauri invoke 强类型封装（与 Rust 严格一致）
│   │   └── commands.ts
│   ├── pages/
│   │   ├── OnboardingPage.tsx           # 首次启动：扫描 + 手动勾选纳管 Agent + 存量接管
│   │   ├── SkillsPage.tsx               # Skills 管理、更新检查、Diff 预览、Agent 挂载矩阵
│   │   ├── McpPage.tsx                  # MCP 管理、密钥表单、连接测试、Agent 同步矩阵
│   │   ├── AgentsPage.tsx               # 全量 22+ Agent 纳管控制、路径覆写、自定义 Agent
│   │   ├── DoctorPage.tsx               # 健康体检、断链修复、备份恢复、Profile 导入导出
│   │   └── SettingsPage.tsx             # 托管目录、定时检查、GitHub Token、代理设置
│   └── components/
│       ├── AgentMatrix.tsx              # 快捷开关矩阵（勾选即同步软链/配置）
│       ├── InstallModal.tsx             # 支持 GitHub URL / npm / PyPI / 本地目录安装
│       ├── UpdateDiffModal.tsx          # 更新日志与文件变更对比弹窗
│       └── ConflictResolveModal.tsx     # 存量冲突与本地脏改决策弹窗
└── src-tauri/                           # Rust Core + Tauri 壳
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── main.rs
        ├── lib.rs                       # Tauri Builder & Command 注册
        ├── db/
        │   ├── mod.rs
        │   ├── migrations.rs            # SQLite DDL 与版本迁移
        │   └── repo.rs                  # CRUD 数据访问层
        ├── registry/
        │   ├── mod.rs
        │   └── agents.rs                # 【内置 22+ 市面主流 Agent 适配器定义】
        ├── core/
        │   ├── store.rs                 # ~/.agenthub/ 目录初始化、store/active 管理
        │   ├── linker.rs                # 跨平台软链接 / Junction / Copy-Sync 引擎
        │   ├── skill_validator.rs       # SKILL.md Frontmatter 校验、chmod +x、私有依赖安装
        │   ├── mcp_patcher.rs           # JSON/JSONC/TOML/YAML 非侵入式 MCP 配置合并器
        │   ├── mcp_tester.rs            # MCP stdio/HTTP initialize 握手探活
        │   ├── updater.rs               # 多源检查更新（GitHub API/Git/npm/PyPI）+ 事务升级
        │   ├── detector.rs              # 本机已安装 Agent 探测 + 存量资产扫描
        │   ├── secrets.rs               # OS Keychain 读写 + 环境变量占位符展开
        │   ├── doctor.rs                # 断链、冲突、环境依赖体检与自动修复
        │   └── backup.rs                # 备份管理 & agenthub.lock.json 导入导出
        └── commands/                    # 暴露给前端的 Tauri Commands
            ├── agents.rs
            ├── skills.rs
            ├── mcps.rs
            ├── updates.rs
            └── system.rs
```

---

## 3. 全量 Agent 适配器注册表（覆盖市面主流 22+ 软件）

所有 Agent 定义统一写在 `src-tauri/src/registry/agents.rs` 中，采用**声明式数据驱动**，同时支持用户在界面中**覆盖任意路径**或**新增自定义 Agent**。

### 3.1 路径变量约定
- `~`：用户主目录（macOS `/Users/<u/>`，Linux `/home/<u/>`，Windows `%USERPROFILE%`）
- `$APPDATA`：macOS `~/Library/Application Support`，Windows `%APPDATA%`，Linux `~/.config`
- `$VSCODE_GLOBAL`：`$APPDATA/Code/User/globalStorage`

### 3.2 内置 Agent 清单（22 个内置 + 通用标准 + 自定义）

#### A. AI 原生 IDE（7 个）
| ID | 显示名称 | 本机安装探测规则（任一命中即标记「已检测」） | 全局 Skills 目录 | 全局 MCP 配置文件路径 | MCP 格式 & Root Key |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `cursor` | **Cursor** | `/Applications/Cursor.app` 或 `~/.cursor` 或 `$APPDATA/Cursor` | `~/.cursor/skills/` *(兼容检测 `$APPDATA/Cursor/User/skills/`)* | `~/.cursor/mcp.json` | JSON / `mcpServers` |
| `windsurf` | **Windsurf** | `/Applications/Windsurf.app` 或 `~/.codeium/windsurf` | `~/.codeium/windsurf/skills/` | `~/.codeium/windsurf/mcp_config.json` | JSON / `mcpServers` *(远程用 `serverUrl`)* |
| `antigravity` | **Antigravity** | `~/.gemini/antigravity` 或 `~/.gemini/config` | `~/.gemini/config/skills/` | `~/.gemini/antigravity/mcp_config.json` | JSON / `mcpServers` |
| `trae` | **Trae / Trae CN** | `/Applications/Trae.app` 或 `~/.trae` / `$APPDATA/Trae` | `~/.trae/skills/` | `$APPDATA/Trae/User/mcp.json` *(支持自定义覆写)* | JSON / `mcpServers` |
| `kiro` | **Kiro (AWS)** | `/Applications/Kiro.app` 或 `~/.kiro` | `~/.kiro/skills/` | `~/.kiro/settings/mcp.json` | JSON / `mcpServers` |
| `zed` | **Zed** | `/Applications/Zed.app` 或 `~/.config/zed` | `~/.config/zed/skills/` *(实验性/可扩展)* | `~/.config/zed/settings.json` | JSONC / `context_servers` *(Zed 专用 Schema)* |
| `qoder` | **Qoder** | `/Applications/Qoder.app` 或 `~/.qoder` | `~/.qoder/skills/` | `~/.qoder/mcp.json` | JSON / `mcpServers` |

#### B. 主流 IDE 插件 / 扩展（7 个）
| ID | 显示名称 | 本机安装探测规则 | 全局 Skills 目录 | 全局 MCP 配置文件路径 | MCP 格式 & Root Key |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `vscode-copilot` | **VS Code / Copilot** | `~/.copilot` 或 `$APPDATA/Code` | `~/.copilot/skills/` | `$APPDATA/Code/User/mcp.json` *(兼容 `~/.copilot/mcp-config.json`)* | JSON / `servers` |
| `cline` | **Cline (VS Code)** | `$VSCODE_GLOBAL/saoudrizwan.claude-dev` 或 `~/.cline` | `~/.cline/skills/` | `$VSCODE_GLOBAL/saoudrizwan.claude-dev/settings/cline_mcp_settings.json` | JSON / `mcpServers` |
| `roo-code` | **Roo Code (VS Code)** | `$VSCODE_GLOBAL/rooveterinaryinc.roo-cline` 或 `~/.roo` | `~/.roo/skills/` | `$VSCODE_GLOBAL/rooveterinaryinc.roo-cline/settings/mcp_settings.json` | JSON / `mcpServers` |
| `kilo-code` | **Kilo Code (VS Code)** | `$VSCODE_GLOBAL/kilocode.kilo-code` 或 `~/.kilocode` | `~/.kilocode/skills/` | `$VSCODE_GLOBAL/kilocode.kilo-code/settings/mcp_settings.json` | JSON / `mcpServers` |
| `continue` | **Continue** | `~/.continue` | `~/.continue/skills/` | `~/.continue/config.yaml` *(或 `~/.continue/mcpServers/` 目录)* | YAML / `mcpServers` |
| `augment` | **Augment Code** | `~/.augment` | `~/.augment/skills/` | `~/.augment/settings.json` | JSON / `mcpServers` |
| `amazon-q` | **Amazon Q Developer** | `~/.aws/amazonq` | `~/.aws/amazonq/skills/` | `~/.aws/amazonq/mcp.json` | JSON / `mcpServers` |

#### C. CLI / 终端 Coding Agent（7 个）
| ID | 显示名称 | 本机安装探测规则 | 全局 Skills 目录 | 全局 MCP 配置文件路径 | MCP 格式 & Root Key |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `claude-code` | **Claude Code** | `which claude` 或 `~/.claude` | `~/.claude/skills/` | `~/.claude.json` | JSON / `mcpServers` |
| `codex` | **OpenAI Codex CLI** | `which codex` 或 `~/.codex` | `~/.codex/skills/` *(亦读 `~/.agents/skills/`)* | `~/.codex/config.toml` | **TOML** / `[mcp_servers.<id>]` |
| `gemini-cli` | **Gemini CLI** | `which gemini` 或 `~/.gemini` | `~/.gemini/skills/` | `~/.gemini/settings.json` | JSON / `mcpServers` |
| `opencode` | **OpenCode** | `which opencode` 或 `~/.config/opencode` | `~/.config/opencode/skills/` *(亦读 `~/.agents/skills/`)* | `~/.config/opencode/opencode.json` | JSONC / `mcp` *(专用格式: `type: local/remote`, `command: []`)* |
| `goose` | **Goose (Block)** | `which goose` 或 `~/.config/goose` | `~/.config/goose/skills/` | `~/.config/goose/config.yaml` | **YAML** / `extensions` *(Goose 专用 Schema)* |
| `amp` | **Amp (Sourcegraph)** | `which amp` 或 `~/.config/amp` | `~/.config/agents/skills/` | `~/.config/amp/settings.json` | JSON / `amp.mcpServers` |
| `qwen-code` | **Qwen Code / Kimi CLI** | `which qwen` 或 `~/.qwen` | `~/.qwen/skills/` | `~/.qwen/settings.json` | JSON / `mcpServers` |

#### D. 桌面对话客户端（3 个）
| ID | 显示名称 | 本机安装探测规则 | 全局 Skills 目录 | 全局 MCP 配置文件路径 | MCP 格式 & Root Key |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `claude-desktop` | **Claude Desktop** | `/Applications/Claude.app` 或 `$APPDATA/Claude` | *(不支持本地目录 Skills，仅纳管 MCP)* | `$APPDATA/Claude/claude_desktop_config.json` | JSON / `mcpServers` |
| `cherry-studio` | **Cherry Studio** | `/Applications/Cherry Studio.app` 或 `$APPDATA/CherryStudio` | *(不支持)* | 通过导出/配置导入适配或自定义路径 | JSON / `mcpServers` |
| `lm-studio` | **LM Studio** | `/Applications/LM Studio.app` 或 `~/.lmstudio` | *(不支持)* | `~/.lmstudio/mcp.json` | JSON / `mcpServers` |

#### E. 开放标准目录与自定义（2 个）
| ID | 显示名称 | 说明 | 全局 Skills 目录 | 全局 MCP 路径 |
| :--- | :--- | :--- | :--- | :--- |
| `universal-agents` | **Universal Skills 标准 (`~/.agents/skills`)** | Codex、OpenCode、Antigravity、Windsurf 等均会读取的跨 Agent 开放标准目录 | `~/.agents/skills/` | *(无)* |
| `custom-*` | **用户自定义 Agent** | 用户可点击「+ 添加自定义 Agent」，填写名称、Skills 路径、MCP 路径、格式（JSON/TOML/YAML）与 Root Key | 用户指定 | 用户指定 |

> [!IMPORTANT]
> **防重复加载提示（Universal 去重规则）**：由于 Codex、OpenCode、Antigravity 等同时支持读取 `~/.agents/skills/` 和自身专属目录，当用户同时勾选 `universal-agents` 与这些 Agent 时，UI 应在 Agent 卡片上显示提示徽章：「该 Agent 已自动读取 Universal 目录，建议只在一处挂载同一 Skill，避免重复注入上下文」。

---

## 4. 首次启动向导与「显式纳管控制模型」

这是用户最关心的安全边界与交互入口，必须严格按以下流程实现：

### 4.1 首次启动 3 步向导（Onboarding）

```mermaid
flowchart LR
    S1["Step 1: 本机环境探测\n只读扫描 22+ Agent\n区分已检测 / 未检测"] --> S2["Step 2: 手动勾选纳管范围\n逐个开关 Skills / MCP 控制权\n支持预览与覆写路径"]
    S2 --> S3["Step 3: 存量资产接管扫描\n仅扫描已勾选 Agent\n导入托管 / 保持独立 / 跳过"]
    S3 --> Main["进入主工作台"]
```

- **Step 1：只读探测**
  - 并行检测所有内置 Agent 的安装痕迹，以及本机 `git`、`node`/`npx`、`python3`/`uv` 运行时状态。
  - **默认全部为未勾选状态**（或仅高亮显示「已检测到」，要求用户主动勾选确认后才生效），绝对不私自改写任何文件。
- **Step 2：手动选择控制权（细粒度到 Skills / MCP 维度）**
  - 列表默认展示「本机已检测到的 Agent」，底部提供「展开全部 24 个内置 Agent」与「+ 添加自定义 Agent」。
  - 每个 Agent 卡片提供三个独立控制项：
    1. **总开关**（是否纳管该软件）
    2. **Skills 控制开关**（若该软件支持 Skills）：允许添加、删除、更新软链接
    3. **MCP 控制开关**（若该软件支持 MCP）：允许添加、删除、更新 MCP 配置节点
    4. **展开设置**：查看/编辑 Skills 目录路径、MCP 配置文件路径、链接模式（默认 `symlink`，可切 `copy_sync`）。
- **Step 3：存量资产接管（Adopt Wizard）**
  - 仅扫描在 Step 2 中被勾选的 Agent：
    - 扫描其 Skills 目录中现有的真实文件夹（非软链）
    - 扫描其 MCP 配置文件中现有的 `mcpServers` 条目
  - 若发现同名 Skill 存在于多个 Agent，自动聚合展示，并让用户选择处理方式：
    - **纳入 AgentHub 统一托管（推荐）**：复制一份入 `store/<id>/local-imported/`，原目录备份至 `backups/`，并在对应 Agent 目录替换为指向 `active/` 的软链接。
    - **暂不接管（保持原样）**：留在原位，AgentHub 在列表将其标灰为「外部非受管资产」，不会修改或删除它。

### 4.2 随时动态变更控制权（Agents 管理页）
在软件运行后的任何时候，用户进入 **Agents 管理页** 都可以：
- **新增纳管某个软件**：勾选后可选「将当前已启用的 Skills/MCP 一键同步过去」或「空白纳管，之后手动勾选」。
- **关闭某个软件的纳管**：关闭时弹窗提供两个清晰选项：
  1. **保留现场（推荐）**：停止后续控制，现有的软链/配置保持不变（或将软链解绑为独立实体副本，避免未来卸载 AgentHub 后失效）。
  2. **彻底清理**：移除由 AgentHub 挂载到该软件的所有受管软链和受管 MCP 条目（绝不误删非受管条目）。

### 4.3 后端强校验守卫（Permission Guard）
Rust Core 中任何涉及目标 Agent 的写操作（`bind_skill`, `unbind_skill`, `sync_mcp`, `remove_mcp`），第一行必须执行守卫校验：
```rust
fn assert_agent_permission(db: &Repo, agent_id: &str, kind: AssetKind) -> Result<()> {
    let agent = db.get_managed_agent(agent_id)?;
    match kind {
        AssetKind::Skill if !agent.manage_skills => bail!("Agent {} 未开启 Skills 纳管权限", agent_id),
        AssetKind::Mcp if !agent.manage_mcp => bail!("Agent {} 未开启 MCP 纳管权限", agent_id),
        _ => Ok(())
    }
}
```

---

## 5. 核心存储、软链接与可用性保障引擎

### 5.1 本地托管目录结构（`~/.agenthub/`）

```text
~/.agenthub/
├── db.sqlite                       # 元数据、版本、挂载关系、审计日志
├── settings.json                   # 全局偏好设置
├── staging/                        # 事务化下载、构建、校验临时区（成功后原子 move）
├── store/                          # 【不可变版本库】
│   ├── skills/
│   │   └── <skill-slug>/
│   │       ├── <version_or_sha>/   # 完整目录（SKILL.md, scripts/, references/, assets/）
│   │       └── ...
│   └── mcps/
│       └── <mcp-slug>/
│           ├── <version_or_sha>/   # 本地源码 / 独立 venv / 独立 node_modules / 二进制
│           └── ...
├── active/                         # 【第一级软链接指针】
│   ├── skills/
│   │   └── <skill-slug> -> ../../store/skills/<skill-slug>/<current_ver>
│   └── mcps/
│       └── <mcp-slug>   -> ../../store/mcps/<mcp-slug>/<current_ver>
└── backups/                        # 自动备份区（按时间戳分目录）
    └── 2026-11-29T23-40-00Z_<reason>/
```

### 5.2 跨平台链接引擎（`core/linker.rs`）
支持三种挂载模式，按平台自动优选并允许按 Agent 覆写：
1. **`symlink`（默认）**：
   - macOS / Linux：`std::os::unix::fs::symlink(active_path, target_path)`
   - Windows：优先尝试目录符号链接 `symlink_dir`，若因未开 Developer Mode 报错 `ERROR_PRIVILEGE_NOT_HELD`，自动无缝降级为 **NTFS Directory Junction**（无需管理员权限，且对所有程序完全透明）。
2. **`copy_sync`（受管副本兜底）**：
   - 适用于极少数明确拒绝跨目录 symlink 的沙箱环境。
   - 拷贝完整目录至目标路径，并在 `agent_bindings` 表记录 `last_synced_hash`。每次 `active/` 切换时自动重新同步覆盖（覆盖前同样检测目标是否被外部改脏）。
3. **原子切换实现（`atomic_switch_active`）**：
   - Unix：在 `active/skills/` 同目录创建临时软链 `.tmp-<slug>-<rand>` 指向新版本，然后调用 `fs::rename` 原子替换 `active/skills/<slug>`。这样即使在切换瞬间有 Agent 正在读该目录，也不会出现“目录不存在”的窗口期。

### 5.3 保证每个 Skill “100% 完美可用”的 5 项工程校验
在安装和升级进入 `active/` 前，`core/skill_validator.rs` 必须自动执行：
1. **目录结构规范化**：
   - 若下载的仓库根目录就是 Skill（包含 `SKILL.md`），直接入库；若是包了一层子目录，支持按 `subpath` 精准提取单个 Skill 目录，绝不把无关 `.git` 或 monorepo 根文件塞进 Agent。
2. **`SKILL.md` 语法预检**：
   - 解析 YAML Frontmatter，校验必需字段 `name` 和 `description` 是否存在且非空；若缺失则给出明确警告并允许用户在弹窗中一键补全或查看原因。
3. **脚本权限自动修复（macOS / Linux）**：
   - 遍历 Skill 目录下的 `scripts/`（以及所有 `.sh`、`.py`、`.rb`、含 `#!/` shebang 的文件），自动赋予 `0755` 可执行权限（`chmod +x`），避免从 Zip/Git 解压后脚本报 `Permission denied`。
4. **私有依赖自动初始化（可选开关，默认开启）**：
   - 若 Skill 目录包含 `package.json`（且存在 `dependencies`），在 `staging` 目录执行 `npm ci --omit=dev`（或 `npm install --omit=dev`）。
   - 若包含 `pyproject.toml` 或 `requirements.txt` 且本机有 `uv`，可按需预建隔离 `.venv`。
5. **完整性 Hash 计算（防脏改丢失）**：
   - 对 Skill 目录下除 `.venv`/`node_modules`/`.DS_Store` 外的全部文件按路径排序计算 SHA-256，写入 `asset_versions.content_hash`。

### 5.4 MCP 托管与非侵入式配置合并引擎（`core/mcp_patcher.rs`）

#### MCP 的统一抽象模型（Canonical MCP Spec）
不论安装来源是什么，AgentHub 内部统一抽象为标准模型，再由各 Agent Adapter 翻译成各自格式：
```json
{
  "slug": "github-mcp",
  "transport": "stdio",           // "stdio" | "sse" | "streamable_http"
  "runtime": "managed_node",      // "managed_node" | "managed_python" | "managed_binary" | "system_cmd" | "remote_url"
  "command": "/Users/xxx/.agenthub/active/mcps/github-mcp/bin/server",
  "args": ["--mode", "stdio"],
  "url": null,
  "headers": {},
  "env_schema": [
    { "key": "GITHUB_PERSONAL_ACCESS_TOKEN", "required": true, "secret": true, "description": "GitHub PAT" }
  ]
}
```

#### 各异构 Agent 的格式翻译器（Patcher Adapters）
- **标准 JSON (`mcpServers`)**：Claude Desktop, Claude Code, Cursor, Antigravity, Kiro, Cline, Roo Code, Kilo Code, Trae, Gemini CLI, Qoder, Augment, Amazon Q, LM Studio。
  - 注意：`~/.claude.json`、`~/.gemini/settings.json` 等文件包含大量其他配置字段！Patcher 必须**读取完整文档 -> 仅修改 `mcpServers[slug]` 节点 -> 保留其余所有键 -> 原子写回（写临时文件后 rename）**。
- **Windsurf 适配**：远程类型将 `url` 映射为 `serverUrl`。
- **VS Code Copilot 适配**：写入 root key `servers`，补充 `type: "stdio" | "http"`。
- **Codex (`config.toml`)**：使用 `toml_edit` 无损操作 `[mcp_servers.<slug>]` table（保留原文件所有注释与排版）。
- **OpenCode (`opencode.json`)**：写入 `mcp.<slug>`，格式转为 `{ "type": "local", "command": [cmd, ...args], "environment": {...}, "enabled": true }` 或 `type: "remote"`。
- **Zed (`settings.json`)**：写入 `context_servers.<slug>`，转为 Zed 专用结构 `{ "command": { "path": cmd, "args": [...], "env": {...} } }`。
- **Goose (`config.yaml`)**：写入 `extensions.<slug>`，转为 Goose 专用 YAML 结构。

#### 密钥安全管理（`core/secrets.rs`）
- 标记 `secret: true` 的环境变量值存储在操作系统原生钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service），`db.sqlite` 中**绝不存明文密钥**。
- 写入具体 Agent 配置文件时，按该 Agent 能力决定写入方式：支持环境变量引用的写 `${ENV_VAR}`，不支持的在写入受管配置时按用户授权注入，并在 UI 明确提示。

---

## 6. 更新检测与事务化一键升级引擎

### 6.1 支持的 5 种安装源（Source Providers）
| `source_type` | 输入示例 | 远程版本检查方式 |
| :--- | :--- | :--- |
| `github` | `https://github.com/owner/repo` 或 `https://github.com/owner/repo/tree/main/skills/my-skill` | 调用 GitHub API `GET /repos/{owner}/{repo}/commits?sha={branch}&path={subpath}&per_page=1`，携带 `If-None-Match: <etag>`。返回 `304` 说明无更新且**不消耗限流配额**；返回新 SHA 说明该子目录确实有更新！ |
| `git` | `git@gitlab.com:team/skills.git#subpath=foo` | 执行 `git ls-remote <url> <ref>` 获取最新 commit SHA；若变化则用 sparse-checkout 仅拉取目标 subpath。 |
| `npm` | `@modelcontextprotocol/server-filesystem` | 请求 `https://registry.npmjs.org/<pkg>/latest` 比较 `version`。 |
| `pypi` | `mcp-server-git` | 请求 `https://pypi.org/pypi/<pkg>/json` 比较 `info.version`。 |
| `local` | `/Users/me/dev/my-custom-skill` | 跳过远程检查，直接从 `active/` 软链指向开发者本地目录（实时生效，方便自研调试）。 |

> **限流保护**：在设置页支持填入可选的个人 GitHub PAT（存在 Keychain），将 GitHub API 限额从 60 次/小时提升至 5000 次/小时；同时支持「批量并发检查（限制并发度 = 5）」与单条点击检查。

### 6.2 事务化一键升级状态机（6 步不可中断安全流程）

```mermaid
stateDiagram-v2
    [*] --> DirtyCheck: 点击升级
    DirtyCheck --> AskUser: 当前目录 Hash != 记录 Hash
    AskUser --> Aborted: 取消
    AskUser --> BackupLocal: 另存备份后继续
    DirtyCheck --> Staging: 目录干净
    BackupLocal --> Staging
    Staging --> BuildAndValidate: 下载新版本至 staging/
    BuildAndValidate --> FailedRollback: 校验失败(删 staging)
    BuildAndValidate --> MoveToStore: 校验通过(SKILL.md / MCP 握手)
    MoveToStore --> AtomicSwitch: 移入 store/id/new_ver
    AtomicSwitch --> SyncTargets: 原子替换 active/id 软链
    SyncTargets --> Completed: 刷新 Copy-Sync 副本 & MCP 配置\n更新 SQLite & 清理超额旧版
```

- **一键回滚（Rollback）**：保留最近 3 个历史版本在 `store/` 中，用户在详情页点击任意旧版本的「回滚至此版本」，直接执行 `AtomicSwitch -> SyncTargets`，1 秒恢复。

---

## 7. SQLite 数据库 Schema（完整可执行 DDL）

放置在 `src-tauri/src/db/migrations.rs`：

```sql
-- 1. Agent 纳管配置表（内置 + 自定义）
CREATE TABLE managed_agents (
    id                  TEXT PRIMARY KEY,          -- 如 'claude-code', 'cursor', 'custom-1'
    name                TEXT NOT NULL,             -- 显示名称
    category            TEXT NOT NULL,             -- 'ide' | 'extension' | 'cli' | 'desktop' | 'universal' | 'custom'
    is_builtin          INTEGER NOT NULL DEFAULT 1,
    is_detected         INTEGER NOT NULL DEFAULT 0,-- 最近一次探测是否已安装
    manage_skills       INTEGER NOT NULL DEFAULT 0,-- 【核心控制权】是否允许控制 Skills
    manage_mcp          INTEGER NOT NULL DEFAULT 0,-- 【核心控制权】是否允许控制 MCP
    skills_path_override TEXT,                     -- 用户自定义覆写路径（为空则用注册表默认）
    mcp_path_override   TEXT,                      -- 用户自定义 MCP 配置路径
    link_mode           TEXT NOT NULL DEFAULT 'symlink', -- 'symlink' | 'copy_sync'
    custom_spec_json    TEXT,                      -- 自定义 Agent 的格式规则 JSON
    updated_at          TEXT NOT NULL
);

-- 2. 已安装资产主表（Skills & MCPs）
CREATE TABLE assets (
    id                  TEXT PRIMARY KEY,          -- UUID
    kind                TEXT NOT NULL,             -- 'skill' | 'mcp'
    slug                TEXT NOT NULL,             -- 唯一目录名/配置键名（同 kind 唯一）
    display_name        TEXT NOT NULL,
    description         TEXT,
    source_type         TEXT NOT NULL,             -- 'github' | 'git' | 'npm' | 'pypi' | 'local' | 'imported'
    source_url          TEXT,                      -- 仓库 URL 或包名或本地路径
    source_ref          TEXT,                      -- branch / tag
    source_subpath      TEXT,                      -- Monorepo 子目录路径
    current_version_id  TEXT,                      -- 指向当前 active 的 asset_versions.id
    latest_remote_ver   TEXT,                      -- 最近检查到的远端最新版本/SHA
    latest_remote_msg   TEXT,                      -- 最新 commit message / release notes 摘要
    update_available    INTEGER NOT NULL DEFAULT 0,
    remote_etag         TEXT,                      -- GitHub API ETag 缓存
    last_checked_at     TEXT,
    mcp_config_json     TEXT,                      -- 仅 MCP：Canonical MCP Spec JSON（不含密钥值）
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(kind, slug)
);

-- 3. 版本实体表（对应 store/<kind>/<slug>/<version>/）
CREATE TABLE asset_versions (
    id                  TEXT PRIMARY KEY,          -- UUID
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    version_label       TEXT NOT NULL,             -- 如 'v1.2.0' 或 7位 commit SHA
    commit_sha          TEXT,
    store_rel_path      TEXT NOT NULL,             -- 相对 ~/.agenthub/store/ 的路径
    content_hash        TEXT NOT NULL,             -- 安装时目录内容 SHA-256（用于脏改检测）
    installed_at        TEXT NOT NULL
);

-- 4. Agent 挂载绑定表（多对多关系）
CREATE TABLE agent_bindings (
    id                  TEXT PRIMARY KEY,
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    agent_id            TEXT NOT NULL REFERENCES managed_agents(id) ON DELETE CASCADE,
    scope               TEXT NOT NULL DEFAULT 'global', -- 'global' | 'project'
    project_root        TEXT,                      -- scope='project' 时的项目路径
    target_path         TEXT NOT NULL,             -- 实际软链路径或配置文件路径
    link_mode           TEXT NOT NULL,             -- 'symlink' | 'junction' | 'copy_sync' | 'config_patch'
    last_synced_hash    TEXT,
    status              TEXT NOT NULL DEFAULT 'active', -- 'active' | 'broken' | 'conflict' | 'dirty'
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    UNIQUE(asset_id, agent_id, scope, project_root)
);

-- 5. 密钥索引表（真实值存 OS Keychain，不落盘明文）
CREATE TABLE secret_refs (
    id                  TEXT PRIMARY KEY,
    asset_id            TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    env_key             TEXT NOT NULL,             -- 如 'GITHUB_PERSONAL_ACCESS_TOKEN'
    keychain_account    TEXT NOT NULL,             -- OS Keychain 中的 lookup key
    is_set              INTEGER NOT NULL DEFAULT 0,
    updated_at          TEXT NOT NULL,
    UNIQUE(asset_id, env_key)
);

-- 6. 操作审计与备份记录表
CREATE TABLE operation_logs (
    id                  TEXT PRIMARY KEY,
    action              TEXT NOT NULL,             -- 'install' | 'upgrade' | 'rollback' | 'bind' | 'unbind' | 'adopt' | 'repair'
    target_summary      TEXT NOT NULL,
    backup_path         TEXT,
    success             INTEGER NOT NULL,
    detail_json         TEXT,
    created_at          TEXT NOT NULL
);
```

---

## 8. 前后端通信契约（Tauri IPC Commands）

前端 `src/api/commands.ts` 严格对接以下 Rust Commands：

### 8.1 Agent 探测与纳管控制
- `detect_local_agents() -> Vec<AgentStatusDto>`：只读探测全部内置 + 自定义 Agent 安装状态与现有配置概览。
- `update_agent_control(agent_id, manage_skills, manage_mcp, skills_path_override, mcp_path_override, link_mode, cleanup_on_disable: bool) -> AgentStatusDto`
- `add_custom_agent(spec: CustomAgentInput) -> AgentStatusDto`
- `delete_custom_agent(agent_id, cleanup: bool) -> ()`
- `scan_unmanaged_assets(agent_ids: Vec<String>) -> Vec<DiscoveredAssetDto>`：扫描已勾选 Agent 中的存量 Skills/MCP。
- `adopt_discovered_assets(decisions: Vec<AdoptDecision>) -> AdoptResultDto`：执行接管（导入托管并替换为软链 / 跳过）。

### 8.2 Skills 管理
- `list_skills() -> Vec<SkillItemDto>`（包含版本、更新状态、各已纳管 Agent 的挂载状态）
- `install_skill(req: InstallSkillRequest) -> SkillItemDto`（支持 GitHub URL/subpath、Git、本地文件夹；可指定初始挂载的 Agent 列表）
- `uninstall_skill(asset_id, remove_from_agents: bool) -> ()`
- `toggle_skill_binding(asset_id, agent_id, enabled: bool, conflict_strategy?: 'backup_replace' | 'abort') -> BindingResultDto`
- `list_skill_versions(asset_id) -> Vec<AssetVersionDto>`
- `rollback_asset(asset_id, target_version_id) -> ()`

### 8.3 MCP 管理
- `list_mcps() -> Vec<McpItemDto>`
- `install_mcp(req: InstallMcpRequest) -> McpItemDto`（支持 npm 包、PyPI 包、GitHub 仓库、自定义 stdio/SSE/HTTP 配置）
- `update_mcp_config(asset_id, config: CanonicalMcpSpec, secrets: HashMap<String, String>) -> McpItemDto`（更新参数与 Keychain 密钥，并自动同步到所有已绑定的 Agent）
- `toggle_mcp_binding(asset_id, agent_id, enabled: bool) -> BindingResultDto`
- `test_mcp_connection(asset_id) -> McpHealthResultDto`（启动探活并返回暴露的 tools 列表）
- `uninstall_mcp(asset_id, remove_from_agents: bool) -> ()`

### 8.4 更新检测与一键升级
- `check_updates(asset_ids?: Vec<String>) -> Vec<UpdateCheckResultDto>`（为空则并发检查全部）
- `preview_update_diff(asset_id) -> UpdateDiffDto`（返回 commit 列表、变更文件清单及 `SKILL.md` diff）
- `upgrade_asset(asset_id, dirty_strategy?: 'abort' | 'backup_and_overwrite') -> UpgradeResultDto`
- `upgrade_all_available() -> BatchUpgradeResultDto`

### 8.5 健康体检与备份迁移
- `run_doctor() -> DoctorReportDto`（检查断链、脏改、冲突、缺少 `SKILL.md`、缺少 node/uv/git、MCP 缺少必填密钥）
- `fix_doctor_issue(issue_id) -> ()`
- `export_profile_lockfile(dest_path) -> ()`（导出不含明文密钥的 `agenthub.lock.json`）
- `import_profile_lockfile(src_path) -> ImportPlanDto`

---

## 9. 前端页面与核心交互规格

整体采用 **左侧固定导航栏（220px）+ 右侧内容区** 的 macOS/现代桌面工具风格，支持浅色/深色模式跟随系统，以及系统托盘菜单（展示更新数、快捷触发检查更新、打开主窗口）。

1. **首次启动向导（`OnboardingPage`）**
   - 仅当 `settings.onboarding_completed == false` 时进入。
   - 明确告知「未勾选的软件不会被任何操作修改」，清晰展示「本机已检测到 N 个 Agent」与可展开的「全部 24 个支持列表」。
2. **Skills 中心（`SkillsPage`）**
   - 顶部工具栏：搜索框、来源筛选、**「检查全部更新」**按钮、**「一键升级 (N)」**（有更新时高亮）、**「+ 安装 Skill」**按钮。
   - 卡片/表格每行包含：Skill 名称与简介、当前版本 + 来源徽章、**更新状态按钮**（点击可查看 Changelog/Diff 并一键升级）、以及 **Agent 挂载开关矩阵**（仅展示已开启 `manage_skills` 的 Agent 图标，点击即时建立/移除软链，状态绿灯/红灯即时反馈）。
   - 右侧抽屉（Drawer）：查看 `SKILL.md` 渲染预览、本地路径快捷打开、历史版本与一键回滚、本地修改状态检测。
3. **MCP 中心（`McpPage`）**
   - 与 Skills 类似，增加**传输类型标签**（`stdio` / `SSE` / `HTTP`）、**「测试连接」按钮**（实时返回可用 Tools 数量与耗时）、**环境变量与密钥配置面板**（带眼睛掩码图标，存入系统 Keychain）。
   - 勾选某个 Agent 图标即自动将标准 MCP 翻译并无损写入该 Agent 的 JSON/TOML/YAML 配置文件；取消勾选即精准移除该条目。
4. **Agents 纳管中心（`AgentsPage`）**
   - 按分类（AI IDE / IDE 插件 / CLI Agent / 桌面客户端 / 开放标准 / 自定义）展示所有 Agent。
   - 每个卡片清晰呈现：本机探测状态、**控制 Skills 开关**、**控制 MCP 开关**、实际路径（支持一键在 Finder/资源管理器打开与手动覆写路径）、当前已挂载数量。
   - 顶部提供「重新探测本机软件」与「+ 添加自定义 Agent」。
5. **健康体检与备份（`DoctorPage`）**
   - 一键扫描展示健康分与问题列表，每条问题附带「一键修复」按钮。
   - 提供 `backups/` 历史列表（一键恢复任意历史快照）与 `agenthub.lock.json` 导出/导入。

---

## 10. 给 AI 的分阶段实施路线图与验收标准

为确保 AI 稳扎稳打、每步都可编译运行并通过自动化验证，按以下 5 个里程碑顺序推进：

### Milestone 1：工程骨架、数据库与全量 Agent 注册表
- **交付内容**：初始化 Tauri 2.0 + React + Tailwind + shadcn/ui 工程；完成 `db/migrations.rs`、`registry/agents.rs`（完整录入上述 24 个内置 Agent 的跨平台路径与探测规则）和 `core/detector.rs`。
- **验收标准**：
  - `cargo test` 覆盖所有 24 个 Agent 的路径解析测试（macOS/Windows/Linux）。
  - 启动桌面应用后能真实探测到本机已安装的 Agent，且不修改本机任何外部文件。

### Milestone 2：存储仓库、两级软链接引擎与 Onboarding 流程
- **交付内容**：实现 `core/store.rs`、`core/linker.rs`（含原子切换与 Copy-Sync）、`core/skill_validator.rs`（Frontmatter 校验 + `chmod +x`）、`OnboardingPage` 和 `AgentsPage`（含权限守卫与存量接管扫描）。
- **验收标准**：
  - 编写沙箱集成测试（使用临时目录模拟多个 Agent 目录）：
    1. 未勾选纳管的 Agent 调用绑定接口必报权限错误。
    2. 勾选后安装 Skill，验证 `target -> active -> store/<ver>` 两级软链完整，且目录内 `scripts/run.sh` 具备执行权限。
    3. 模拟目标目录存在同名真实文件夹，验证备份至 `backups/` 且原数据无损。

### Milestone 3：多源更新检测、Diff 预览与事务化一键升级/回滚
- **交付内容**：实现 `core/updater.rs`（GitHub API + ETag + subpath、Git、npm、PyPI、Local）、脏改 Hash 校验、事务升级、历史版本回滚，以及 `SkillsPage` + `InstallModal` + `UpdateDiffModal`。
- **验收标准**：
  - 使用本地 Bare Git Repo 模拟上游提交：验证「检查更新 -> 检测到新 commit -> 预览文件 diff -> 点击一键升级 -> `active/` 原子切换 -> 所有已绑定 Agent 立刻读取到新版内容 -> 一键回滚恢复旧版」。
  - 模拟人工修改 `store/` 下文件内容后触发升级，验证成功拦截并弹出脏改保护确认。

### Milestone 4：MCP 托管、多格式配置合并器与密钥安全管理
- **交付内容**：实现 `core/mcp_patcher.rs`（覆盖 JSON、JSONC、TOML `toml_edit`、YAML 及 Windsurf/VS Code/Codex/OpenCode/Zed/Goose 专用 Schema 转换）、`core/secrets.rs`（OS Keychain）、`core/mcp_tester.rs` 与 `McpPage`。
- **验收标准**：
  - 针对每种格式准备含注释与已有配置的 Fixture 文件，单元测试验证：写入受管 MCP 后原有字段与注释 100% 保留；更新配置后仅受管节点变更；移除后精准还原无残留；密钥不落盘明文至 SQLite。

### Milestone 5：Doctor 体检、Profile 导入导出、系统托盘与打包发布
- **交付内容**：实现 `core/doctor.rs`、`core/backup.rs`、`DoctorPage`、`SettingsPage`、系统托盘图标与定时静默检查更新，配置 Tauri 打包脚本。
- **验收标准**：
  - 模拟删除 `store/` 内目录制造断链，验证 Doctor 精准检出并能一键修复/清理。
  - `npm run tauri build` 在本机零错误构建出可直接安装的桌面应用包（macOS `.app`/`.dmg`）。
