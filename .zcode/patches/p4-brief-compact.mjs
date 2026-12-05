import fs from 'node:fs';

// brief.ts: service-facing pre-assembly note text cap.
{
  const p = 'src/memory/brief.ts';
  let s = fs.readFileSync(p, 'utf8');
  const from = "/** Default per-list item cap for relevant/stale knowledge lists. */\nexport const BRIEF_MAX_NOTES_PER_LIST = 200;";
  const to = from + "\n\n/**\n * Pre-assembly note text cap used by the surface brief. Tighter than the\n * storage default so one long note cannot dominate the assembled response;\n * the full text stays readable via source_read continuation pages.\n */\nexport const BRIEF_SERVICE_MAX_NOTE_CHARS = 4_000;";
  const i = s.indexOf(from);
  if (i < 0) throw new Error('brief.ts anchor not found');
  fs.writeFileSync(p, s.slice(0, i) + to + s.slice(i + from.length));
  console.log('patched', p);
}

// service.ts: import the new cap.
{
  const p = 'src/surface/service.ts';
  let s = fs.readFileSync(p, 'utf8');
  const from = "import { buildMemoryBrief, BRIEF_MAX_NOTES_PER_LIST, type MemoryBriefStructure } from '../memory/brief.ts';";
  const to = "import { buildMemoryBrief, BRIEF_MAX_NOTES_PER_LIST, BRIEF_SERVICE_MAX_NOTE_CHARS, type MemoryBriefStructure } from '../memory/brief.ts';";
  const i = s.indexOf(from);
  if (i < 0) throw new Error('service.ts import anchor not found');
  fs.writeFileSync(p, s.slice(0, i) + to + s.slice(i + from.length));
  console.log('patched import in', p);
}

// brief-compact.ts: never drop the byte-budget truncation report or the
// task_truncation marker the service already produced; they are tiny and
// carry the "detail lives in source_read" contract.
{
  const p = 'src/memory/brief-compact.ts';
  let s = fs.readFileSync(p, 'utf8');
  const from = "{ name: 'other', value: Object.fromEntries(Object.entries(full).filter(([key]) => !['tasks', 'memory', 'last_sessions', 'graph', 'limitations', 'truncated'].includes(key))) },";
  const to = "{ name: 'other', value: Object.fromEntries(Object.entries(full).filter(([key]) => !['tasks', 'memory', 'last_sessions', 'graph', 'limitations'].includes(key)).filter(([key]) => key !== 'truncated' ? true : (out_truncated_keep(full, key), true))) },";
  // simpler approach: keep 'truncated' out of the filter list entirely.
  const to2 = "{ name: 'other', value: Object.fromEntries(Object.entries(full).filter(([key]) => !['tasks', 'memory', 'last_sessions', 'graph', 'limitations'].includes(key))) },";
  const i = s.indexOf(from);
  if (i < 0) throw new Error('brief-compact anchor not found');
  s = s.slice(0, i) + to2 + s.slice(i + from.length);
  // 'other' now carries the upstream truncated list; mergeSections already
  // copies plain keys, so it survives into the compact output.
  fs.writeFileSync(p, s);
  console.log('patched', p);
}
