export * from './mcp.module'
export * from './mcp-host'
// What apps/api wires by name: the controller the bearer-token middleware is bound to, the root
// discovery rewrite main.ts mounts, and the caller type the tools receive.
export {
  McpController,
  MCP_ROOT_WELL_KNOWN_ROUTES,
  mcpRootWellKnownRewrite,
  type McpAuthContext,
} from '@nestledjs/mcp'
