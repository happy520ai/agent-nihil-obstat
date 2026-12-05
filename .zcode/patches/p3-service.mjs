import fs from 'node:fs';
const p = 'src/surface/service.ts';
let s = fs.readFileSync(p, 'utf8');
const cut = (from, to, repl) => {
  const i = s.indexOf(from);
  if (i < 0) throw new Error('anchor not found: ' + from.slice(0, 70));
  const j = s.indexOf(to, i);
  if (j < 0) throw new Error('tail not found: ' + to.slice(0, 70));
  s = s.slice(0, i) + repl + s.slice(j + to.length);
};

// 1. Single source for the unmet cap now lives in session-continuity.
cut(
  "import { enforceBriefByteBudget, selectBriefTasks, BRIEF_MAX_UNMET_CHECKS } from './brief-bounds.ts';",
  "};",
  "import { enforceBriefByteBudget, selectBriefTasks } from './brief-bounds.ts';"
);

// 2. Cap note text BEFORE assembly inside the knowledge projection; the
//    100K storage default would otherwise let one note dominate the payload.
cut(
  "      // Knowledge lists are bounded before assembly; overall counts stay complete.\n      limits: { maxNotes: BRIEF_MAX_NOTES_PER_LIST },\n    });",
  "    });",
  "      // Knowledge lists and note text are bounded before assembly; overall\n      // counts stay complete. The service cap is tighter than the storage\n      // default: full note text stays readable via source_read continuation.\n      limits: { maxNotes: BRIEF_MAX_NOTES_PER_LIST, maxNoteChars: BRIEF_SERVICE_MAX_NOTE_CHARS },\n    });"
);

// 3. The unmet cap now happens inside buildSessionContinuity with an additive
//    marker; the manual slice here silently dropped the report.
cut(
  "    const lastSessions = buildSessionContinuity(briefNotes, nativeTasks);\n    // Unmet checks are the highest-priority continuity data; cap them too and\n    // report the cap additively instead of growing the payload unboundedly.\n    const lastSessionsBounded: typeof lastSessions = lastSessions.unmet_checks.length > BRIEF_MAX_UNMET_CHECKS\n      ? { ...lastSessions, unmet_checks: lastSessions.unmet_checks.slice(0, BRIEF_MAX_UNMET_CHECKS) }\n      : lastSessions;\n",
  "\n",
  "    const lastSessions = buildSessionContinuity(briefNotes, nativeTasks);\n"
);

// 4. The include_memory_context branch passes through the same enforcement,
//    which now also knows how to drop memory_context.required_facts.
cut(
  "    return enforceBriefByteBudget({\n      ...base,\n      memory_context: {",
  "memory_context: {",
  "    return enforceBriefByteBudget({\n      ...base,\n      memory_context: {"
);

fs.writeFileSync(p, s);
console.log('patched', p);
