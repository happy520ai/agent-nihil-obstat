import fs from 'node:fs';
const p = 'src/surface/brief-bounds.ts';
let s = fs.readFileSync(p, 'utf8');
const cut = (from, to, repl) => {
  const i = s.indexOf(from);
  if (i < 0) throw new Error('anchor not found: ' + from.slice(0, 60));
  const j = s.indexOf(to, i);
  if (j < 0) throw new Error('tail not found: ' + to.slice(0, 60));
  s = s.slice(0, i) + repl + s.slice(j + to.length);
};

// 1. Re-export the unmet cap so service.ts has a single source of truth.
cut(
  "import type { LedgerTask } from '../ledger/ledger.ts';",
  "import type { LedgerTask } from '../ledger/ledger.ts';",
  "import type { LedgerTask } from '../ledger/ledger.ts';\nexport { BRIEF_MAX_UNMET_CHECKS } from '../memory/session-continuity.ts';"
);

// 2. DROP_PLAN: add last_sessions.unmet_checks, then memory_context facts.
cut(
  "const DROP_PLAN: readonly KeyPath[] = [\n  ['memory', 'knowledge', 'relevant'],\n  ['memory', 'knowledge', 'stale'],\n  ['last_sessions', 'recent'],\n  ['touched'],\n  ['graph'],\n  ['connected'],\n  ['memory'],\n];",
  "];",
  `const DROP_PLAN: readonly KeyPath[] = [
  ['memory', 'knowledge', 'relevant'],
  ['memory', 'knowledge', 'stale'],
  ['last_sessions', 'recent'],
  ['last_sessions', 'unmet_checks'],
  ['memory_context', 'required_facts'],
  ['touched'],
  ['graph'],
  ['connected'],
  ['memory'],
];`
);

// 3. minimalTasks: whitelist instead of blacklist strip, so the last resort
//    cannot leave a huge id/verdict/migrationWarning behind.
cut(
  "/** Strip per-task payload fields (never the task rows themselves). */\nfunction minimalTasks(tasks: unknown): unknown {\n  if (!Array.isArray(tasks)) return tasks;\n  return tasks.map((task) => {\n    if (task === null || typeof task !== 'object' || Array.isArray(task)) return task;\n    const record = task as Record<string, unknown>;\n    const { declaredFiles, title, ...rest } = record;\n    return rest;\n  });\n}",
  "}",
  `/** Last-resort task projection: keep only the fields a session needs to resume. */
function minimalTasks(tasks: unknown): unknown {
  if (!Array.isArray(tasks)) return tasks;
  return tasks.map((task) => {
    if (task === null || typeof task !== 'object' || Array.isArray(task)) return task;
    const record = task as Record<string, unknown>;
    const keep: Record<string, unknown> = {
      id: record['id'],
      status: record['status'],
      ...(record['verdict'] !== undefined ? { verdict: record['verdict'] } : {}),
    };
    return keep;
  });
}`
);

// 4. Hard final enforcement + metadata recheck after the drop loop.
cut(
  "  if (utf8Bytes(out) > budgetBytes && Array.isArray(out['tasks'])) {\n    out['tasks'] = minimalTasks(out['tasks']);\n    truncated.push('task_fields');\n  }\n  if (truncated.length > 0) {\n    out['truncated'] = [...new Set(truncated)].sort();\n    const limitations = Array.isArray(out['limitations']) ? out['limitations'] as string[] : [];\n    out['limitations'] = [...limitations, 'Brief response exceeded its byte budget; full task, memory and touched-file detail is readable via brief(source_read:true) continuation pages.'];\n  }\n  return out as T;",
  "  return out as T;",
  `  if (utf8Bytes(out) > budgetBytes && Array.isArray(out['tasks'])) {\n    out['tasks'] = minimalTasks(out['tasks']);\n    truncated.push('task_fields');\n  }
  // The metadata we just appended counts against the budget too: re-measure
  // after adding it, and never return a record that still exceeds the cap.
  if (truncated.length > 0) {
    const limitations = Array.isArray(out['limitations']) ? out['limitations'] as string[] : [];
    const limitation = 'Brief response exceeded its byte budget; full task, memory and touched-file detail is readable via brief(source_read:true) continuation pages.';
    out['truncated'] = [...new Set(truncated)].sort();
    out['limitations'] = [...limitations, limitation];
  }
  if (utf8Bytes(out) > budgetBytes) {
    // Terminal fallback: the record is still over budget after every drop.
    // Keep the additive report honest (it is tiny) and drop the bulk sections
    // wholesale rather than returning an unbounded response.
    out['memory'] = null;
    out['last_sessions'] = null;
    out['touched'] = null;
    out['graph'] = null;
    out['connected'] = null;
    out['memory_context'] = null;
    if (utf8Bytes(out) > budgetBytes && Array.isArray(out['tasks'])) out['tasks'] = [];
    const kept = new Set(truncated);
    kept.add('memory'); kept.add('last_sessions'); kept.add('touched'); kept.add('graph'); kept.add('connected'); kept.add('memory_context');
    out['truncated'] = [...kept].sort();
  }
  return out as T;`
);
fs.writeFileSync(p, s);
console.log('patched', p);
