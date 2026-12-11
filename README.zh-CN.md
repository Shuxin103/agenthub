# AgentHub — 本地 MCP & Skills 统一管理软件

[English](./README.md) | **简体中文**

全栈 TypeScript（**Electron + React 19 + Tailwind CSS + SQLite**）构建的本地 AI Agent 资产管理工具，统一管理 **Skills**、**MCP 服务** 与 **全局指令（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`）**，支持两级软链接原子升级、秒级回滚、GitHub 检索对齐与跨设备加密备份。

> **直接下载**：已提供 **macOS (Apple Silicon)**、**Windows (x64)** 与 **Linux (x64)** 预构建安装包，请前往 [Releases 页面](https://github.com/Shuxin103/agenthub/releases/latest) 下载。

---

## 核心特性

1. **内置市面 25 款主流 AI Agent + 自定义 Agent**：
   - **AI IDE**：Cursor、Windsurf、Antigravity、Trae / Trae CN、Kiro、Zed、Qoder
   - **IDE 插件**：VS Code / Copilot、Cline、Roo Code、Kilo Code、Continue、Augment Code、Amazon Q Developer
   - **CLI Agent**：Claude Code、OpenAI Codex CLI、Gemini CLI、OpenCode、Goose、Amp、Qwen Code / Kimi CLI
   - **桌面客户端**：Claude Desktop、Cherry Studio、LM Studio
   - **开放标准**：Universal Skills (`~/.agents/skills`)
2. **默认零侵入 & 显式纳管控制**：
   - 首次启动先只读探测本机已安装软件，由你手动勾选要控制哪些软件的 **Skills**、**MCP** 与 **全局指令**，并可扫描接管存量资产。取消管理并保留时，Skills 和全局指令会保留独立副本，已托管 MCP 固定在当前版本。
   - 后端权限守卫强制拦截任何未授权 Agent 的写入操作。
3. **两级软链接原子升级与秒级回滚**：
   - 所有版本存入 `~/.agenthub/store/`，`~/.agenthub/active/` 指向激活版本，各 Agent 软链指向 `active/`。
   - 点击检查更新 → 预览提交记录与 `SKILL.md` Diff → 本地脏改保护 → 原子切换瞬间同步全部 Agent → 支持随时回滚至历史版本。
4. **Skills 目录与更新来源**：
   - 完整目录级软链接（保留 `scripts/`、`references/`、`assets/` 相对路径）、`SKILL.md` Frontmatter 校验、脚本自动补齐 `chmod +x`、可选自动初始化私有依赖（npm / uv）、支持 Copy-Sync 受管副本兜底。已有 Skill 接管后，可在详情页填写 Git/GitHub 更新来源，保留接管时的版本以供回滚。
5. **多格式无损 MCP 配置合并 + 系统钥匙串加密**：
   - 自动适配 JSON / JSONC / TOML / YAML 及各软件专用 Schema，写前自动备份，保留原有注释与用户手动配置；敏感环境变量通过 Electron `safeStorage` 加密存储。npm/PyPI 本地 MCP 可安装到独立版本目录、检查更新并回滚。远程 MCP 和任意本地命令按外部配置管理。
6. **全局指令中心（`CLAUDE.md` / `AGENTS.md` / `GEMINI.md`）**：
   - 默认内置全局 `CLAUDE.md`、`AGENTS.md` 与 `GEMINI.md` 托管编辑，支持多 Agent 共享同一份全局指令（通过 `~/.agenthub/active/rules/*.md` 两级文件软链实时同步）、从本机已有文件一键导入、保存自动生成不可变版本快照并支持一键回滚。
7. **GitHub 发现、批量对齐与灵活安装（Skills & MCP）**：
   - **GitHub Skills 搜索**：支持按 Skill 关键字（GitHub Code Search）或仓库关键字 / 直连 `owner/repo` 检索，在线预览 `SKILL.md` 并一键安装分发到勾选的 Agents。
   - **本地 Skills ↔ GitHub 批量来源对齐**：自动扫描本地缺失上游来源的 Skills（通过目录名、`.git`、元数据与已知仓库目录索引），预览置信度与匹配结果后一键批量补齐更新来源，后续即可一键检查更新。
   - **GitHub MCP 搜索与自动解析**：支持按 MCP 关键字、项目关键字或直连仓库 URL 自动提取 `README.md` 中的 `mcpServers` JSON/JSONC 配置、`package.json`、`pyproject.toml` 与 Monorepo 子包；识别远程 HTTP/SSE、环境变量与密钥占位符，支持一键托管安装、外部运行安装或回填表单微调。
8. **本地 Skills 去重整理与源头防重**：
   - **一键去重合并**：自动识别「内容 100% 一致（可无损合并）」「同上游源但版本不同」「同名不同内容」三类重复 Skills，将多份实体副本合并为同一份共享文件、原子重指各 Agent 软链接（保留各 Agent 目录名）并自动继承已对齐的 GitHub 上游来源。
   - **接管源头同内容合并**：扫描并接管多 Agent 存量资产时，若多个 Agent 存在内容完全一致的物理拷贝，直接复用同一份托管文件，不再复制生成 `codex-*` / `opencode-*` 冗余副本。
9. **按需健康体检、批量管理与每月自动整库备份**：
   - 手动触发健康体检（检测断链、空目录 / 未展开源码包、跨 locale 稳定脏改、运行时环境并一键修复），支持自动备份快照（连同磁盘目录文件一并安全清理）与操作审计日志批量删除，支持导出 `agenthub.lock.json`。
   - **Skills 与 MCP 多选批量操作**：支持 Skills 同仓缓存加速批量更新、批量分发与批量删除，支持 MCP 一键多选分发到多个 Agent 及双模式批量卸载。
   - 支持**每月自动整库压缩备份**（每 30 天将 `db.sqlite`、`settings.json` 与 `store/` 归档到自动快照目录，自动保留最近 3 份月度包），支持自定义历史版本保留数（设为 `1` 时新版本更新成功后自动清理旧版本）。

## 架构与设计文档

- 完整 0-1 产品与工程设计方案见：[docs/agenthub_design_spec.md](./docs/agenthub_design_spec.md)

## 接管与原样恢复

Agents 页的「扫描并接管存量资产」会显示入口和实际源路径。多个 Agent 指向同一个真实 Skill 目录时，接管后共用一份托管文件。共享 MCP 配置的软链接可以在预览中单独确认。

关闭 Agent 权限时，优先选择「恢复接管前状态」。AgentHub 会核对并恢复原始文件、软链接或 MCP 条目，并提供结果清单。旧版记录需要可核实的本机备份。后续手动修改与原始备份缺失会列为待处理项。

## 外部 MCP 更新

在「MCP」页可手动检查，也可启用运行期间每天检查一次。发现新版后，点击「按原方式升级」才会应用。可识别的 `npx`、`uvx` 启动项会更新版本参数，重新连接时由原启动器加载。可确认来源的 npm 全局包或 pip 虚拟环境会在原位置升级。未知来源与远程服务仍按原方式维护。

## 项目工作区

导入项目目录后，可编辑项目中的 Skills、`AGENTS.md`、`CLAUDE.md` 和文档，也可添加子目录和 Markdown 或 TXT 文件。通过「浏览项目目录」可以逐级查看本地文件、预览 UTF-8 文本或在文件管理器中定位。删除前会保存自动快照。打开目录后可将其移动到另一个已导入项目，遇到同名目标时可更换路径。选中指令或 Skill 后，可通过软链接供同一项目中的 Codex 和 Claude Code 使用。

为工作区配置 Git 上游后，点击「检查项目更新」。确认差异后勾选要更新的文件。遇到本地改动时，可保留本地、采用上游或手动合并文本。更换文件前 AgentHub 会保留原文件备份。

## 自动备份快照

自动快照默认保存到 `~/.agenthub/backups/`。可在「系统设置 → 自动备份快照」为后续快照选择目录，也可恢复默认设置。历史快照随原目录保留，健康体检会汇总可访问的路径。

## 跨设备备份与恢复

在「系统设置 → GitHub 同步与本地备份」可打开 GitHub 创建私有仓库，填写仓库地址或 `用户名/仓库名`。GitHub HTTPS 可以使用当前仓库的细粒度令牌，推送需要 Contents 读写。SSH 和其他 Git 地址使用本机凭据。输入备份口令后，可保存加密文件或推送到 `agenthub-backup` 分支。每次推送创建一个快照提交。Git 上传还可以选择「选择性加密」，将符合筛选条件的普通 Skill 文本放在明文目录中。MCP、数据库、配置和识别出的凭据留在加密分片，恢复会验证明文文件的完整性。明文的历史提交仍由 Git 保留。

在另一台设备的首次向导选「从 Git 或备份文件恢复」。填同一仓库和分支，或打开加密文件，再输入原口令。确认恢复前会显示资产数量，可选择恢复 Agent 挂载关系。同名资产默认保留。日常从 Git 恢复时，可选择更新同名托管资产，程序会保护手动修改过的 Skills、指令和 Agent 配置。

完整备份包含托管 `store` 目录、SQLite 数据库及资产清单和 MCP 凭据。恢复利用资产清单重建目标设备的本地数据库和授权挂载，并导入可移植的历史版本。同平台与架构下，托管 npm MCP 优先恢复备份中的运行目录。Python 或跨平台运行环境按记录的版本重建。外部程序及目录需要能在新设备上使用。

「系统设置 → 外观」可以选择明亮、暗色或跟随系统。

## 预构建安装包

前往 [Releases](https://github.com/Shuxin103/agenthub/releases/latest) 下载对应平台版本：

- **macOS (Apple Silicon)**：下载 `AgentHub-<版本>-arm64.dmg` 拖入「应用程序」；因未经过 Apple 公证，首次打开若提示拦截，终端执行 `xattr -cr /Applications/AgentHub.app` 后重新打开即可。
- **Windows (x64)**：运行 `AgentHub.Setup.<版本>.exe`；如需启用目录软链接，建议开启 Windows「开发者模式」（或使用内置 Copy-Sync 模式）。
- **Linux (x64)**：下载 `AgentHub-<版本>.AppImage`，执行 `chmod +x AgentHub-<版本>.AppImage && ./AgentHub-<版本>.AppImage`。

## 开发与运行

```bash
# 安装依赖
npm install

# 运行核心引擎自动化测试
npm test

# 构建并启动桌面应用
npm start

# 打包 macOS 桌面应用（输出在 release/mac-arm64/AgentHub.app）
npm run package:mac

# 打包 macOS DMG 安装包
npm run package:dmg

# 打包 Windows (NSIS) / Linux (AppImage)
npx electron-builder --win nsis --x64
npx electron-builder --linux AppImage --x64
```

## 开源协议

MIT
