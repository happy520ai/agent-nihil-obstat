# M30 O0–O1 — Dashboard 构建制品与 smoke（T-221）

- 实测环境：Windows + Node v24.14.0。
- 本次目标：在 clean build 后以真正安装形态（插件 manifest + `dist` bundle）执行 smoke；不更新真实客户端、不发布。

## 构建契约

- `plugins/ano-dashboard/package.json` 是插件版本唯一来源；`build.mjs` 每次构建前清空 `dist`，同步 plugin manifest 版本，从同一来源生成 runtime package，并在产物缺失/空时失败。
- `verify:all` 与 GitHub Actions workflow 都先构建当前插件再跑安装形态 smoke，避免旧 `dist` 假通过。
- smoke 校验零 MCP tools、MCP App HTML、当前 workspace 资源、operations v1 schema 与安装目录产物；负向测试锁定版本漂移、manifest 错误、资源 schema/URI 错误、缺失或空 bundle 失败。
- Dashboard 的网络服务仍只绑定 loopback、只读，不增加远程暴露或认证承诺。

## 本机证据

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | 通过 |
| `npm run build:all` | 通过 |
| `node scripts/smoke-dashboard-plugin.ts` | 通过 |
| `node --test test/unit/dashboard-plugin-smoke.test.ts test/unit/dashboard-build-contract.test.ts` | 15/15 通过 |
| `ANO_TEST_PYTHON_REQUIRED=1 ANO_TEST_PYTHON=C:/Python314/python.exe ANO_TEST_CONCURRENCY=4 npm run verify:all` | 14/14 checks 通过；包含插件构建与安装形态 smoke |
| strict coverage | 2,920 pass / 0 fail / 0 skipped；97.81% line / 88.58% branch / 97.21% function |

CI workflow 已定义 CPython 3.14 + `pytest==9.1.1` required lane、`npm run build:all` 与 `node scripts/smoke-dashboard-plugin.ts`。本报告是本机等价验证，不代表 GitHub Actions 已实际运行。

## 未验证 / 明确排除

- GitHub-hosted runner 对 `actions/setup-python@v6` `python-path` 输出与 workflow 的真实执行尚未验证。
- Linux/macOS 未验证；本地制品验证仅为 Windows + Node 24。
- `plugins/marketplace.json` 的历史版本记录未改动；版本发布和已安装副本 hash 一致性不在本次范围。
- 未更新/安装真实 ZCode 客户端、未发布、未开放非 loopback 服务；这些均未获本次授权。
