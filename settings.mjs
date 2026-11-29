import path from 'node:path';
export const root = path.resolve(process.env.AGENT_MCP_DATA || path.join(process.env.LOCALAPPDATA || process.cwd(), 'LocalAgentMCP'));
export const port = Number(process.env.AGENT_MCP_PORT || 4738);
export const origin = 'http://127.0.0.1:' + port;

