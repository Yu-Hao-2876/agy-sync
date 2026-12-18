# AGY Sync

面向 Antigravity 多设备用户的跨机记忆、插件配置与插件生态同步插件。

## 核心设计原则

- **零额外 Token 占用**：不注册常驻 `rules/AGENTS.md`、不注册 `mcp_config.json`、不注入 `hooks.json`，日常对话零上下文负担；全部操作在侧边栏 Sidecar 面板完成。
- **完全无侵入**：不修改宿主 `app.asar`、不注入 CDP DOM、不修改 `~/.gemini/config/config.json`，所有本地写入仅在用户点击确认后触发，卸载即零残留。
- **低内存、低磁盘占用**：空闲无常驻文件内容缓存、无磁盘轮询/文件监听、不写磁盘日志（仅保留 40 条环形内存记录）；回滚快照仅增量保存本次实际变更文件并默认滚动保留 3 份。
- **完全脱敏与零隐私采集**：零遥测、不采集 OS 用户名与主机名（默认随机匿名设备标识）；强制文件名黑名单与内容正则脱敏网关，绝不收集、读取或上传 API Key / Token / Cookie / 私有工作区目录路径；本机家目录自动归一化为 `{{AGY_HOME}}`。
- **零第三方 npm 生产依赖**：纯 Node.js ESM（利用原生 `fetch`、`node:zlib`、`node:crypto`、`node:sqlite`）。

## 支持的 4 种同步方式

1. **本地云盘同步目录**（推荐普通用户）：自动探测 OneDrive、坚果云、iCloud Drive、Dropbox、Google Drive、百度网盘同步空间、Syncthing，选定目录后点击「一键同步」即由云盘客户端后台秒传。
2. **WebDAV 云盘直连**（免装桌面客户端）：原生支持坚果云、Alist / OpenList（可挂载阿里云盘/夸克/百度/115）、Nextcloud、群晖/飞牛 NAS 等标准 WebDAV 服务。
3. **Git 私有仓库**：支持 GitHub / Gitee / GitCode / 自建 Git 仓库；采用 `--depth 1` 浅拉取、匿名提交，Token 仅通过临时 askpass 注入并立即销毁，永不写入 `.git/config`。
4. **便携迁移包（`.agysync.zip`）**：离线标准 ZIP 一键导出与智能合并导入。

## V1 默认同步模块

- **灵魂人格与长期记忆（`agy-soul`）**：角色卡、用户卡、关系卡、头像、共享记忆、核心印象、第一人称日记（双端新增条目自动智能拼接，绝不互相覆盖）、设置与脱敏全局绑定。
- **全局规则（`core-rules`）**：`~/.gemini/GEMINI.md`、`~/.gemini/settings.json`。
- **插件配置与轻量记忆（`plugin-configs`）**：`agy-memewiki`、`gemini-empire`（仅策略配置，不碰 `secrets.json`）、`archive-manager`、`agy-wallpaper-prism`、`agy-screen-companion`、`agy-market`（自动剥离 `githubToken`）、`gemini-neko-cockpit`。
- **表情自定义收藏（`meme-collection`）**：通过 `node:sqlite` 实现安全导出与双端行级合并。
- **插件生态清单（`plugin-roster`）**：只读对比双端已装插件（社区市场 / 官方 / 本地自研），标出缺失项与仓库源。
- **按需可选项**：全局 Skills、本地未上架插件干净源码、`agy-memewiki` 词库 DB、自定义路径规则。

## 安装与测试

### Windows (PowerShell)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

### macOS / Linux
```bash
bash ./scripts/install.sh
```

### 运行测试
```bash
npm test
```

### 本地独立调试面板
```bash
npm run dev
```
