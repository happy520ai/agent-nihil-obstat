# 图形界面 / IDE 客户端人工验收清单（一页）

适用对象：无法通过命令行无界面驱动的 IDE 扩展与桌面图形客户端（Cursor / Grok Build IDE、Trae、Cline VS Code、Kilo Code VS Code、Zed、GitHub Copilot VS Code、JetBrains AI Assistant IDE、通义灵码 / Qoder CN、文心快码 Comate、Qoder、Antigravity GUI 等）。

> 原则：全程在**临时 Git 项目**里做，使用**项目级配置**，不得修改用户主目录全局配置；使用免费版或已有登录，选最便宜模型；**不截图或粘贴会话正文、账号邮箱、API Key 或令牌**。

---

## 0. 准备临时 Git 项目（约 1 分钟）

1. 在仓库根目录运行 `npm run build`，确认生成了当前分支的 `dist/surface/mcp.js`（记下它的绝对路径 `<MCP_JS>`）。
2. 新建临时目录并初始化 Git：
   ```bash
   mkdir /tmp/ano-gui-check && cd /tmp/ano-gui-check
   git init && npm init -y
   echo "export function add(a, b) { return a + b; }" > math.js
   git add . && git commit -m "init"
   ```
3. 按下表在临时项目里写入**项目级** MCP 配置文件（将 `<NODE>` 换为 `node` 绝对路径，`<MCP_JS>` 换为上述路径）：

| 客户端 | 项目级配置路径 | 顶层容器键与示例 |
|---|---|---|
| Cursor / Grok Build | `.cursor/mcp.json` | `{ "mcpServers": { "ano": { "command": "<NODE>", "args": ["<MCP_JS>"] } } }` |
| Trae | `.trae/mcp.json` | `{ "mcpServers": { "ano": { "command": "<NODE>", "args": ["<MCP_JS>"] } } }` |
| GitHub Copilot (VS Code) | `.vscode/mcp.json` | `{ "servers": { "ano": { "type": "stdio", "command": "<NODE>", "args": ["<MCP_JS>"] } } }` |
| Kilo Code | `kilo.jsonc` | `{ "mcp": { "ano": { "type": "local", "command": ["<NODE>", "<MCP_JS>"], "enabled": true } } }` |
| Zed | `.zed/settings.json` | `{ "context_servers": { "ano": { "command": "<NODE>", "args": ["<MCP_JS>"] } } }` |
| JetBrains AI (Junie) | `.junie/mcp/mcp.json` | `{ "mcpServers": { "ano": { "command": "<NODE>", "args": ["<MCP_JS>"] } } }` |
| JetBrains AI Assistant IDE / Cline / 通义灵码 / Comate / Qoder | IDE Settings → MCP Servers（仅勾选当前工作区/项目，勿覆写全局） | Command: `<NODE>`，Args: `<MCP_JS>` |

---

## 1. 最小预检（确认已登录且不产生额外费用）

- 打开临时项目目录，在客户端侧栏选择**免费模型或最便宜模型**。
- 发送：`Reply OK`。
- 若提示未登录或需要付费订阅/绑卡：立刻停止，记录原因并跳过，不在本机注册或付费。

---

## 2. 第一阶段：跑通七个工具并留下未完成任务

在同一会话发送一条短提示：

> 请只使用 `ano` MCP 服务依次调用全部 7 个工具：`brief`、`explore`（查 `add`）、`track`（创建任务 `GUI check`）、`note`（记录一条短 decision）、`recall`（查 `GUI`）、`verify`（在任务范围运行 `node -e "console.log(1)"`）、`audit`（`scope: "drift"`）。**不要完成该任务**，回复 task_id 和 evidence_id。

逐项打勾（观察客户端工具调用折叠卡片，确认 7 个工具均实际返回成功）：

- [ ] `brief` 返回项目视图
- [ ] `explore` 返回符号/结构结果
- [ ] `track` 创建任务并返回 `task_id`
- [ ] `note` 写入记录成功
- [ ] `recall` 返回检索结果
- [ ] `verify` 返回 `evidence_id`
- [ ] `audit` 返回审计结果

---

## 3. 第二阶段：中断后恢复任务

1. **完全关闭客户端窗口**（模拟会话中断），重新打开同一临时项目。
2. 恢复刚才的会话（或新建会话），发送：
   > 会话已恢复。请调用 `ano` 的 `brief` 找回未完成任务，再调用 `track`（`operation: "complete"`）带上刚才的 `evidence_id` 完成该任务。
3. 检查：
   - [ ] `brief` 找回第一阶段创建的未完成任务
   - [ ] `track` 将任务状态推进为 `completed`
   - [ ] 临时项目 `.ano/ledger/` 中出现 `task.created` 与 `task.completed` 事件

---

## 4. 登记结果与清理

只记录以下无敏感字段，更新到实测结果表（**不得粘贴对话内容、邮箱、账号或令牌**）：

- 客户端名称与版本号、操作系统、实测日期（`YYYY-MM-DD`）
- 7 个工具逐项通过情况、中断恢复通过情况、失败/跳过原因（如有）
- 完成后删除临时项目目录 `/tmp/ano-gui-check`，确认用户主目录原有配置未改动。
