# M30 P0–P2 — pytest 证据与 Python L0/L1 支持矩阵

## 支持边界

- pytest 证据适配器与 Python 静态结构支持分开陈述。
- 本机已实测组合：Windows + Node v24.14.0 + CPython 3.14.3 (`C:/Python314/python.exe`) + pytest 9.1.1。
- required 模式 `ANO_TEST_PYTHON_REQUIRED=1` 要求设置绝对解释器路径、文件存在且 `python -m pytest --version` 成功；失败时直接 fail，不 fallback、不 skip。CI workflow 固定 CPython 3.14、安装 pytest 9.1.1 并向 npm test 传 required 环境变量。
- Python 结构层默认仍为 `ENABLE_PYTHON_STRUCTURE=false`，状态仍是 `supported-fixture-only`。本次没有访问或写入真实 Python 项目，没有升级通用支持声明。
- Linux/macOS 与 GitHub-hosted workflow 本次未实测。

## pytest fail-closed 覆盖

JUnit XML 由 ANO 独占、有界、用后即删；pytest 退出码与 XML 计数交叉核验。现有与新增测试覆盖通过/失败/skip/no-tests/collection error/internal error(exit 3)/usage error(exit 4)、畸形与缺失 XML、退出码/XML 矛盾、超限/DOCTYPE/符号链接产物、恶意环境变量与 timeout。stdout/stderr 不作为通过计数依据。

## Python L0/L1 fixture 覆盖

新增 `degraded-edges` 完整 golden fixture，精确比较语法错误文件和 scope-budget 超限导入器产生的 unknown/caveat 与 T1 覆盖；不把 heuristic/unknown 升格为 value-confirmed。相对/flat/namespace/mixed fixture、TYPE_CHECKING、条件/动态导入、`.pyi`、roots escape、symlink 与 flag-off TS/JS 兼容由既有 fixture/unit/red-team 回归覆盖。静态抽取仍只用 Tree-sitter WASM，不运行或导入被测 Python。

## 本机验证结果（2026-12-09）

- required pytest 集成：`ANO_TEST_PYTHON_REQUIRED=1 ANO_TEST_PYTHON=C:/Python314/python.exe node --test test/integration/verify-pytest.test.ts` → **6 通过，0 跳过**（五场景、幂等、环境消毒、timeout 清理与源码漂移均运行真实 pytest）。
- Python 定向组：`node --test --test-concurrency=1 test/integration/python-structure.test.ts test/integration/verify-pytest.test.ts test/unit/pytest-adapter.test.ts test/redteam/pytest-evidence-boundary.test.ts test/redteam/python-structure-boundary.test.ts` → **57/57 通过，0 跳过**。
- 全仓 `verify:all`：`ANO_TEST_PYTHON_REQUIRED=1 ANO_TEST_PYTHON=C:/Python314/python.exe ANO_TEST_CONCURRENCY=4 npm run verify:all` → **14/14 checks 通过**。
- strict coverage 原始报告：**2,920 passed / 0 failed / 0 skipped**；行 **97.81%**、分支 **88.58%**、函数 **97.21%**。PM 质量报告中单个命令单元的测试摘要不是全量总数；全量总数以 strict coverage 原始报告为准。

## 明确未验证 / 未授权

- pytest 版本矩阵只实测 pytest 9.1.1；CI 配置已接线但未在 GitHub Actions 真正运行。
- 真实 Python 项目只读验收与 P3/P4 支持状态升级未授权；默认结构层开关保持关闭。
- 不据此宣称支持其他 OS、Python/pytest 版本、Python runner、框架、L2/type inference 或跨语言调用图。
