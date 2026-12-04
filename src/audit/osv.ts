import type { AuditFinding, AuditSeverity, OnlineScanner } from './types.ts';
import { makeFinding, sha256 } from './util.ts';

const OSV_BATCH_URL = 'https://api.osv.dev/v1/querybatch';
const BATCH_SIZE = 1000;

interface OsvVulnerability {
  id?: unknown;
  severity?: unknown;
  database_specific?: unknown;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * OSV batch results commonly carry only `id`/`modified`, and CVSS entries hold
 * a vector (`CVSS:3.1/...`), not a base score. A missing or unrecognised rating
 * therefore keeps the existing conservative default; the scanner never claims
 * a numeric score it did not actually receive.
 */
function severityOf(vulnerability: OsvVulnerability): AuditSeverity {
  const databaseSeverity = record(vulnerability.database_specific)?.severity;
  if (typeof databaseSeverity === 'string') {
    const normalized = databaseSeverity.toLowerCase();
    if (normalized === 'critical' || normalized === 'high') return 'high';
    if (normalized === 'moderate' || normalized === 'medium') return 'medium';
    if (normalized === 'low') return 'low';
  }

  if (Array.isArray(vulnerability.severity)) {
    for (const item of vulnerability.severity) {
      const score = record(item)?.score;
      if (typeof score !== 'string' || !/^\d+(?:\.\d+)?$/.test(score)) continue;
      const value = Number(score);
      if (value >= 7) return 'high';
      if (value >= 4) return 'medium';
      return 'low';
    }
  }
  return 'medium';
}

function vulnerabilityFinding(name: string, version: string, vulnerability: OsvVulnerability): AuditFinding {
  // A vulnerability without a usable id cannot become a stable rule: dropping it
  // would silently turn a malformed batch into "no vulnerabilities".
  if (typeof vulnerability.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(vulnerability.id)) {
    throw new Error('OSV query returned a vulnerability without a usable id');
  }
  const rule = `osv/${vulnerability.id}`;
  return makeFinding({
    scope: 'deps',
    rule,
    severity: severityOf(vulnerability),
    message: `OSV reports ${vulnerability.id} for ${name}@${version}`,
    fingerprint: sha256(`osv:${name}:${version}:${vulnerability.id}`),
  });
}

/** Creates an explicitly-injected OSV batch scanner; callers control when network access is allowed. */
export function createOsvOnlineScanner(fetchImpl: typeof fetch = fetch): OnlineScanner {
  return async (request) => {
    if (request.scope !== 'deps' || request.packages.length === 0) return [];

    const packages = [...new Map(
      request.packages
        .filter((pkg) => pkg.name.length > 0 && pkg.version.length > 0 && pkg.version !== 'unknown')
        .map((pkg) => [`${pkg.name}\0${pkg.version}`, pkg] as const),
    ).values()];
    const findings: AuditFinding[] = [];

    for (let offset = 0; offset < packages.length; offset += BATCH_SIZE) {
      const batch = packages.slice(offset, offset + BATCH_SIZE);
      const response = await fetchImpl(OSV_BATCH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ queries: batch.map((pkg) => ({ package: { name: pkg.name, ecosystem: 'npm' }, version: pkg.version })) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`OSV query failed with HTTP ${response.status}`);

      const body = record(await response.json());
      if (!body || !Array.isArray(body.results)) throw new Error('OSV query returned an invalid batch response');
      // querybatch returns exactly one result per query, in order. A short or
      // long array means the response cannot be aligned with the packages, so
      // fail loudly instead of reporting the missing packages as clean.
      if (body.results.length !== batch.length) {
        throw new Error(`OSV query returned ${body.results.length} results for ${batch.length} queries`);
      }
      for (const [index, raw] of body.results.entries()) {
        const result = record(raw);
        if (!result) throw new Error(`OSV query returned a malformed result at index ${index}`);
        if (result.vulns !== undefined && !Array.isArray(result.vulns)) {
          throw new Error(`OSV query returned malformed vulnerabilities at index ${index}`);
        }
        const vulns = result.vulns ?? [];
        const pkg = batch[index];
        if (!pkg) throw new Error(`OSV query returned a result without a matching package at index ${index}`);
        for (const rawVuln of vulns) {
          const vulnerability = record(rawVuln);
          if (!vulnerability) throw new Error(`OSV query returned a malformed vulnerability at index ${index}`);
          findings.push(vulnerabilityFinding(pkg.name, pkg.version, vulnerability));
        }
      }
    }
    return findings;
  };
}
