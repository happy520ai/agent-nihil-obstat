# M45 / M46：基于证据的进化

M45 是合成回放与受控只读灰度演示。M46 提供可选宿主接口 `RepositoryShadow`，默认关闭；两者均不构成生产优化或自动审批。

## 源码检出演示

以下脚本仅在源码检出中提供，不是 npm 命令：

```sh
node scripts/bench/evolution-pilot.ts
node scripts/bench/evolution-shadow-run.ts --verify
```

M45 回放与 M46 `--verify` 是完全合成的离线演示，不读取用户 PM 报告、客户端会话或对话，也不证明真实业务收益或生产可靠性。

M45 的合成流程覆盖候选证据复核和受控只读灰度演练。演练只比较建议与回退，不派发工具、不写任务，也不是现实用户的人工审批或真实流量验证。

可选地对当前检出运行影子观察：

```sh
node scripts/bench/evolution-shadow-run.ts --current
```

只有获得该项目明确授权后才可运行。它仅读取所选根目录中的 PM 质量报告，不会因 npm 安装而启动，也不扫描其他根目录。未经项目授权，不要对用户项目运行。

## 受信宿主显式接入

候选包发布后的库消费者从 `agent-nihil-obstat` 导入。当前候选尚未发布到 npm。受信宿主可显式创建影子存储并将其传给 MCP server：

```ts
import { RepositoryShadow, connectMcpServer } from 'agent-nihil-obstat';

// 所有值由受信宿主配置提供，不得来自工具请求。
const { root, directory, tenantDigest, key, transport, localMetrics } = trustedHost;
const shadow = await RepositoryShadow.attach(
  { root, directory, tenantDigest, key },
  'create',
);
const server = await connectMcpServer(root, transport, shadow);

shadow.watch(result => {
  if (result.status === 'observed') localMetrics.record(result);
});
```

`root` 是宿主明确选择的项目根。`directory` 必须预先存在、独立且位于项目树之外；POSIX 下须为仅所有者可访问，Windows 下由宿主保证专用 ACL。`tenantDigest` 是 64 位小写 SHA-256 摘要；`key` 是受保护来源提供的 32 字节 `Uint8Array`。密钥不得放入工具参数、工作区配置、命令行、报告或源码。transport 与本地 metrics 接收器均由宿主管理。

`watch` 会立即评估，之后按宿主配置周期重复。只处理 `status === 'observed'` 的结果；不可用、撤回或停止状态不应作为建议使用。观察包装器不改写 MCP 响应，也不会再次派发工具。不得将观察结果用于业务系统、Gate、工具执行或自动审批。

正常停机时先关闭 server，再停止影子并在存储目录之外保管返回的可信头：

```ts
await server.close();
const trustedHead = await shadow.stop();
```

`stop()` 会永久停止该存储。重开时，宿主须通过 `expectedHead` 提供外部保存的头并核对快照。若存储或来源无法确认可信，应停止观察、保留现场供复核，不要静默重建。

## 数据与边界

可选观察器只从选定根的质量报告读取有界、非正文元数据，并观察固定 Brief schema 冲突；不读取任务正文或客户端对话。摘要不是匿名化、外部身份或报告来源证明。项目授权、密钥保管、目录隔离及 metrics 留存均由宿主负责。

RepositoryShadow 默认关闭；不授予宿主权限，不改变常规任务或发布流程，不写 Gate 证据，也不宣称生产收益。完整边界见[已知限制](limitations.md)。
