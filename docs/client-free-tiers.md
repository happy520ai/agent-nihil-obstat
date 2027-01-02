# 客户端免费版核实

- 查询日期：2027-01-02
- 依据：[ADR-018](adr/ADR-018-production-readiness.md)「客户端只测免费版本；没有开放接口或没有免费版的客户端放弃支持」
- 方法：只读官方网站和官方文档；没有注册、登录或安装任何客户端
- 范围：本机未安装的 12 个待核实客户端（加上已决定放弃的 CodeGeeX、Tabnine，共 14 个；其余 10 个本机已安装客户端在实测阶段直接验证）

本文只回答“能不能用免费版接入 ANO”。**文档写明可以，不等于已经测过**；支持状态以真实会话的实测记录为准。

## 结论

| 客户端 | 免费版 | 自定义本地 MCP | 结论 |
|---|---|---|---|
| GitHub Copilot | 有 | 可以 | 待实测 |
| Cursor（2026-11-30 起更名 Grok Build） | 有 | 可以 | 待实测 |
| Trae | 有 | 可以 | 待实测，只能人工操作 |
| Cline | 软件免费，模型自备 | 可以 | 待实测，需先有模型来源 |
| Kilo Code | 有 | 可以 | 待实测 |
| Zed | 有，不含托管模型 | 可以 | 待实测，需先有模型来源，只能人工操作 |
| Amazon Q → Kiro | 有 | 可以 | 待实测，以 Kiro 为目标 |
| 通义灵码（现 Qoder CN） | 有，额度很少 | 可以 | 待实测 |
| 文心快码 Comate | 有，额度很少 | 可以 | 待实测 |
| Qoder | 有 | 可以 | 待实测 |
| JetBrains AI | 有，额度很少 | 可以 | 待实测（AI Assistant 插件需人工操作；Junie CLI 有配置文件） |
| Replit Agent | **新用户没有** | 只接受网址，不能启动本地服务 | **不支持** |
| CodeGeeX | 未核实 | 没找到开放接口 | **不支持** |
| Tabnine | 已无免费版 | 不再核实 | **不支持** |

ANO 的 MCP 服务是本机进程，通过标准输入输出通信。“自定义本地 MCP”一栏指客户端能否启动这样的进程。

## 明细

### 可以继续测的 11 个

| 客户端 | 免费额度 | MCP 配置方式 | 限制 | 来源 |
|---|---|---|---|---|
| GitHub Copilot | 每月 2,000 次补全；智能体和 CLI 用一份 AI Credits，官方只写 “limited”，没给数字 | 项目：`.mcp.json` 或 `.github/mcp.json`；用户：`copilot mcp add`，写入 `~/.copilot/mcp-config.json` | 只能自动选模型；不能加购额度 | [套餐](https://docs.github.com/en/copilot/get-started/plans)、[功能对比](https://github.com/features/copilot/plans)、[CLI 的 MCP](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) |
| Cursor / Grok Build | 官方只写 “limited usage”，没给数字 | 项目：`.cursor/mcp.json`；用户：`~/.cursor/mcp.json`。终端版 `grok` 用 `~/.grok/config.toml`（`[mcp_servers.<name>]`）与 `grok mcp add`，同时也兼容读取 `.cursor/mcp.json` | 只能用 Grok 和 Composer 模型 | [更名公告](https://grok.com/news/cursor-is-now-grok-build)、[免费版说明](https://grok.com/help/account-and-billing/pricing)、[MCP](https://docs.grok.com/build/agents-window/mcp) |
| Trae | 每月 5,000 次补全；对话只写 “Limited usage” | 项目：`.trae/mcp.json`，需先在“设置 > MCP”打开项目级 MCP 开关；全局：在设置里添加 | 只能用 Auto 模式 | [价格](https://www.trae.ai/pricing)、[添加 MCP](https://docs.trae.cn/ide_add-mcp-servers) |
| Cline | 软件开源免费，没有自带额度 | 命令行：`cline mcp add`，写入 `~/.cline/data/settings/cline_mcp_settings.json`，可用 `CLINE_MCP_SETTINGS_PATH` 改位置；文档没有写项目级配置 | 正在并入 Replit：2026-12-16 起停止注册，Cline 账号和额度 2027-01-15 停用。之后要自备模型密钥或本地模型 | [并入公告](https://docs.cline.bot/joining-replit)、[MCP](https://docs.cline.bot/mcp/mcp-overview) |
| Kilo Code | `kilo-auto/free` 免费，没给次数上限 | 项目：`kilo.jsonc` 或 `.kilo/kilo.jsonc`；用户：`~/.config/kilo/kilo.jsonc`。键名 `mcp`，文件可带注释 | 免费模型可能记录提示词用于改进服务，只能用临时项目测 | [价格](https://kilo.ai/pricing)、[Auto 模型](https://kilo.ai/docs/code-with-ai/agents/auto-model)、[MCP](https://kilo.ai/docs/automate/mcp/using-in-kilo-code) |
| Zed | 编辑器免费；不含托管模型和补全 | 设置文件的 `context_servers`；MCP 文档没有说明能否按项目配置 | 要自备模型密钥，或接入已登录的外部智能体 | [套餐](https://zed.dev/docs/account/plans-and-pricing)、[MCP](https://zed.dev/docs/ai/mcp) |
| Amazon Q → Kiro | 每月 50 credits | 项目：`.kiro/settings/mcp.json`；用户：`~/.kiro/settings/mcp.json`。IDE 和 CLI 通用；无界面命令 `kiro-cli chat --no-interactive` 可用已保存登录态（仅 `KIRO_API_KEY` 需付费订阅） | 免费版只能用部分模型，不能加购额度。Amazon Q 的 IDE 插件 2027-04-30 停止支持 | [Kiro 计费](https://kiro.dev/docs/billing/)、[Kiro MCP](https://kiro.dev/docs/mcp/configuration/)、[Kiro Headless](https://kiro.dev/docs/cli/headless/)、[Amazon Q 停止支持](https://docs.aws.amazon.com/amazonq/latest/qdeveloper-ug/what-is.html) |
| 通义灵码（Qoder CN） | 体验版：两周专业版试用加 300 Credits，之后只写“有限的体验额度” | 项目：`.mcp.json` 或 `.qoder/settings.json`；用户：`~/.qoder-cn/settings.json` | 项目级服务要先逐个批准 | [账号与订阅](https://docs.qoder.cn/product-overview/account-and-subscription)、[计费](https://help.aliyun.com/zh/lingma/billing-description)、[CLI 的 MCP](https://docs.qoder.cn/cli/mcp-reference) |
| 文心快码 Comate | 个人标准版：首次赠 5,000 积分，7 天有效；补全免费 | 项目：`.comate/mcp.json`，不超过 5,000 行 | 用完赠送额度后能否继续用，官方两处说法不一致，见下文 | [定价](https://cloud.baidu.com/doc/COMATE/s/rlnvnio4a)、[MCP](https://comate.baidu.com/docs/IDE%E5%8A%9F%E8%83%BD/MCP/)、[CLI](https://cloud.baidu.com/doc/COMATE/s/0mrcv8nsa) |
| Qoder | 两周专业版试用加 300 credits；之后可用基础模型，有每日和每月上限，没给数字 | 项目：`qoder mcp add -s project`，写入 `.mcp.json`；用户：`~/.qoder/settings.json` | 免费版可自备模型密钥 | [价格](https://docs.qoder.com/account/pricing)、[CLI 的 MCP](https://docs.qoder.com/cli/mcp-servers) |
| JetBrains AI | AI Free：每 30 天 3 AI credits，约合 3 美元 | IDE 的“Settings > Tools > AI Assistant > Model Context Protocol”里粘贴 JSON，可选只对当前项目生效；Junie CLI 读取项目 `.junie/mcp/mcp.json` 或用户 `~/.junie/mcp/mcp.json`（`mcpServers`） | IDE 需 2025.1 或更新；Android Studio、PyCharm 和 IntelliJ IDEA 社区版不能用 AI Free | [授权与额度](https://www.jetbrains.com/help/ai-assistant/licensing-and-subscriptions.html)、[AI Assistant MCP](https://www.jetbrains.com/help/ai-assistant/mcp.html)、[Junie CLI MCP](https://junie.jetbrains.com.cn/docs/junie-cli-mcp-configuration.html) |

### 不支持的 3 个

| 客户端 | 原因 | 来源 |
|---|---|---|
| Replit Agent | 2026 年 11 月起，免费的 Starter 版不再对新用户开放，只有 3 天试用。自定义 MCP 只能填服务网址，不能启动本机进程 | [Starter 版](https://docs.replit.com/billing/plans/starter-plan)、[连接 MCP](https://docs.replit.com/build/connect-via-mcp) |
| CodeGeeX | 没找到开放的 MCP 接口。由委托人决定放弃，本次没有重新核实 | 无 |
| Tabnine | 已无免费版。由委托人决定放弃，本次没有重新核实 | 无 |

## 和之前记录不同的地方

- **JetBrains AI**：仓库原来写“没有公开 MCP 接口”。官方文档现在写明支持，包括本地进程方式。
- **Replit**：仓库原来写“没有 MCP 接口”。现在有自定义 MCP，但只接受网址，免费版也不再对新用户开放，所以仍不支持。
- **Cursor**：产品已更名为 Grok Build，旧文档网址会跳转。`.cursor/mcp.json` 仍然有效，所以仓库里的 `cursor` 编号不变。
- **Cline**：命令行和插件仍可用，但自带账号和额度即将停用。

## 没能确认的事项

1. GitHub Copilot、Cursor、Trae、Qoder 和 Qoder CN 的免费智能体额度，官方都没有给出具体数字。每个客户端要先跑一次最小调用，再决定能不能跑完整套测试。
2. Comate 的定价页没有给个人标准版列出免费 Auto 模式；CLI 文档却说赠送额度用完后会切换到“Auto 免费模式（每日有限额）”。要在实测时确认。
3. Kiro 免费版使用已保存登录态运行 `kiro-cli chat --no-interactive` 时，是否还有未在文档写明的模型或工具限制，需实测确认（文档已明确 `KIRO_API_KEY` 仅限付费订阅）。
4. JetBrains 各种免费 IDE 授权里，哪些能启用 AI Free，没有逐一确认。
5. 各客户端在中国大陆能否注册和使用，没有核实。

## 维护

价格和额度变化很快。引用本文前先看查询日期；超过 90 天应重新查询，并同时更新日期。
