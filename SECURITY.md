# Security Policy

Agent Nihil Obstat (ANO) inspects local source repositories, project ledgers, and test execution outputs that may contain sensitive data.

## Supported Versions

ANO is distributed exclusively via [GitHub Releases](https://github.com/happy520ai/agent-nihil-obstat/releases) (npm publication is currently deferred). Two pre-release tarballs have been published so far (`v0.1.0-alpha.0` and `v0.1.0`). Only official tarballs published on GitHub Releases for `happy520ai/agent-nihil-obstat` are released packages; `main` is the active development branch.

| Version / Channel | Status | Notes |
| --- | --- | --- |
| `v0.1.0` (GitHub Release, 2026-12-29) | Supported (latest published pre-release) | Accepts security reports. Fixes ship in the next pre-1.0 release rather than being backported to older `0.1.x` tags. |
| `v0.1.0-alpha.0` (GitHub Release, 2026-12-13) | Not supported | Superseded early preview; upgrade to the latest published release. |
| `main` (`0.1.1` in development) | Development branch (unreleased) | Not a published package; security fixes land here before the next tagged GitHub Release. |
| `1.0.x` (future policy, not yet released) | Planned | Once `1.0.0` is released, the latest minor line of the current major version will receive security fixes. |

## Reporting a Vulnerability

**Do not open a public GitHub issue, pull request, or discussion** containing exploit details, unpatched vulnerabilities, credentials, or private transcripts.

Use GitHub's **Private Vulnerability Reporting** channel (enabled on this repository):

- Report privately at: <https://github.com/happy520ai/agent-nihil-obstat/security/advisories/new>
- Or navigate to **Security → Advisories → Report a vulnerability** in the GitHub repository UI.

To help us reproduce and assess the report quickly, please include:

1. Affected release tag or commit SHA, plus OS and Node.js version (`node --version`).
2. Affected component or file path (for example, CLI, MCP server, HTTP/dashboard server, verification adapter, or backup/connect path).
3. Minimal reproduction steps or a proof-of-concept using synthetic data (never real credentials).
4. Expected vs. actual behavior and your assessment of security impact.

## Response Timeline

We handle private reports on a best-effort timeline measured explicitly as follows:

| Milestone | Target | Clock starts |
| --- | --- | --- |
| Initial acknowledgment | Within **72 hours** (3 calendar days) | Date private report is received |
| Triage, reproduction & scope/severity confirmation | Within **7 calendar days** | Date private report is received |
| Status updates on open reports | At least every **14 calendar days** | Date private report is received |
| Remediation & coordinated disclosure | **30 days** (Critical/High), **60 days** (Medium), **90 days** (Low) | Date severity and scope are confirmed during triage |

If a complex fix (for example, a cross-module or protocol-level change) requires more time, we will agree on an updated disclosure date with the reporter inside the private GitHub Security Advisory. We coordinate public disclosure through GitHub Security Advisories (requesting a CVE when applicable) and credit reporters who opt in.

## Design Boundaries & Known Threat Surface

The following security boundaries are part of ANO's architecture (see `docs/security/threat-model.md` for the detailed file-level threat model and open hardening items):

- **Test execution (`verify`)**: `verify` executes the target project's declared test files through `spawn(..., { shell: false })` without an OS sandbox. Treat running `verify` on an untrusted repository as running untrusted code under the current OS user.
- **No dynamic query evaluation**: `recall` does not accept arbitrary query languages or JavaScript expressions; session artifacts and imported records are parsed as untrusted data.
- **Host TypeScript isolation**: the target project's TypeScript installation is not loaded by default.
- **Human-only release actions**: release approval, attestation, baseline approval, and push/publish actions are human CLI or protected-environment workflows, never MCP tools.
- **Host client limits**: MCP host clients currently do not provide output interception; `untrusted: true` metadata is a boundary marker, not a host-enforced sandbox.
- **Local HTTP surfaces**: the read-only UI, dashboard, Connect wizard, and optional HTTP MCP server bind to loopback (`127.0.0.1`) by default; non-loopback HTTP MCP requires explicit `allowRemote: true` and TLS.
- **Durable record vs. caches**: `.ano/ledger/` is the authoritative project record; derived index caches under `.ano/cache/` (such as `views.db` and `graph.db`) can be rebuilt, while `.ano/cache/memory-staging.db` holds non-rebuilt staging state.

## Scope & Safe Harbor

Good-faith security research tested strictly against your own local repositories, fixtures, and instances is welcome. Do not test against third-party repositories, user machines, or GitHub infrastructure you do not own, and never attempt to exfiltrate real credentials or personal data.
