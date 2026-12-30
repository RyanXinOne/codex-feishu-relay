/** The desktop smoke test supplies only simulated data and a disposable CODEX_HOME. */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const server = new McpServer({ name: 'relay-lab', version: '1.0.0' })
server.registerTool('relay_context', { inputSchema: {} }, async (_args, extra) => ({
  content: [
    { type: 'text' as const, text: JSON.stringify({ probeThreadId: extra._meta?.threadId ?? null }) },
  ],
}))
await server.connect(new StdioServerTransport())
