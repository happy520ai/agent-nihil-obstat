# DSH 文档修订与冲突演示

这是一个约五分钟的真实代码路径演示。它读取仓库中两份已跟踪的 DSH 证据报告，把它们映射为同一个 `client.dsh.identity` 事实槽位，再调用现有 AnchorProbe 与 Context verifier。

## 运行

```bash
npm run demo:dsh-conflict
```

也可以直接运行：

```bash
node scripts/demos/dsh-conflict-demo.ts
```

运行输出分三种情况：

1. **按版本处理真实材料**：M11 的 2026-11-22 记录为 v1，M12 的 2026-11-23 修订为 v2；AnchorProbe 应把 v1 标为 superseded，只保留 v2 为 active，不应报 unresolved conflict。因为 v1 verifier 不证明自然语言 claim 的语义支持，最终是 `NEEDS_REVIEW`，不是确定答案。
2. **未解决冲突红队分支**：明确标注为 synthetic fixture；把两条不同内容的记录强制设为同一版本，才测试 `unresolved`、`INSUFFICIENT` 和 `REFUSE (unresolved_conflict)`。
3. **证据缺失分支**：不给任何记录，检查 missing gap 并以 `REFUSE (missing_evidence)` 阻止编造当前事实。

对应材料：

- [旧记录：client-unknowns.md](../evidence/client-unknowns.md)：2026-11-22，M11/T-084，将 DSH/Pi 标为 `unknown`；
- [后续修订：client-deepseek-harness.md](../evidence/client-deepseek-harness.md)：2026-11-23，M12/T-097，将 DeepSeek Harness 标为 `declared`，按证据判定；§5 明确记载 M11→M12 迁移。

## 诚实边界

这个演示的文档到结构化证据映射是**明确写出的两份 DSH 文档专用适配**，不是通用 Markdown 语义解析器。真实文档对验证时间版本的处理；同版本冲突是另一个清楚标注的合成红队场景。它不证明系统已经能从任意自然语言文档自动抽取事实、理解版本关系或发现所有语义冲突。

该脚本只读文档并在内存中运行，不写账本、`.pm`、`.ano` 或客户端配置。
