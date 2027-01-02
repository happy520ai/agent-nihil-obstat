/**
 * Stable entry of the package: embedding the MCP server and its tool contract.
 *
 * Only names exported here follow semantic versioning. Everything else lives in
 * `agent-nihil-obstat/experimental` and may change in any release (ADR-018 S1).
 */
export { connectMcpServer, startMcpServer } from './surface/mcp.ts';
export { toolCatalog } from './surface/tool-catalog.ts';
