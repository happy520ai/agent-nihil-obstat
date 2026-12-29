# Migration notes for 0.1.0

This is a pre-1.0 preview release. Existing seven-tool MCP clients keep the same tool names and the existing required input fields; a release verdict remains separate from human approval.

## Package and handshake versions

The npm manifest, CLI, stdio MCP server, and HTTP server now report `0.1.0`. Consumers that compare a server version should accept the new semver value instead of the previous `0.1.0-alpha.0` value.

## Existing API calls

- `ToolRuntime(projectId)` remains valid. Observation recording is opt-in through additional constructor/call arguments and does not change the normal read-only result.
- Existing `Ledger.open` and `Ledger.append` calls remain valid. Observation options are optional and metadata-only.
- The seven MCP tools remain `brief`, `explore`, `recall`, `track`, `note`, `verify`, and `audit`; no new tool is required for this release.
- Existing `verify` calls remain valid. Go target-matrix fields are optional and only apply when a caller explicitly supplies the matching target evidence.

## New opt-in evolution APIs

M45 synthetic replay and M46 `RepositoryShadow` are separate, opt-in APIs. They do not enable themselves, change an MCP response, grant permissions, write Gate evidence, or switch production traffic. A host that opts into `RepositoryShadow` must provide an isolated directory, tenant binding and an externally held key; those values are not taken from tool input or workspace configuration.

## Operational boundaries

No database migration is required for existing users. Do not treat local synthetic replay, repository metadata, or shadow recommendations as production performance evidence. Production release approval, real-project cutover, external sends and business writes remain separate human-gated operations.
