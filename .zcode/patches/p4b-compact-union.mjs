import fs from 'node:fs';
const p = 'src/memory/brief-compact.ts';
let s = fs.readFileSync(p, 'utf8');
const from = "      if (key === 'memory' || key === 'last_sessions') {\n        out[key] = { ...(out[key] as BriefRecord | undefined), ...(value as BriefRecord) };\n      } else out[key] = value;";
const to = "      if (key === 'memory' || key === 'last_sessions') {\n        out[key] = { ...(out[key] as BriefRecord | undefined), ...(value as BriefRecord) };\n      } else if (key === 'truncated' && Array.isArray(out['truncated']) && Array.isArray(value)) {\n        // Union with the byte-budget truncation report the upstream brief\n        // already produced; compact must not silently erase it.\n        out[key] = [...new Set([...(out['truncated'] as string[]), ...(value as string[])])] as string[];\n      } else out[key] = value;";
const i = s.indexOf(from);
if (i < 0) throw new Error('mergeSections anchor not found');
fs.writeFileSync(p, s.slice(0, i) + to + s.slice(i + from.length));
console.log('patched mergeSections union');
