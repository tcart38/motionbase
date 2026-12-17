import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createServer } from './server.js'

/**
 * Serve one MCP request over streamable HTTP (stateless: a fresh server per request, no sessions).
 * `baseUrl` is where the MotionBase Agent API lives (the server itself) and `token` the caller's bearer
 * `publicBase` the address the client used to reach this server (for download links). The token is forwarded so every tool call runs with the caller's own permissions and audit trail.
 */
export async function handleMcpHttp(req, res, { baseUrl, token, publicBase }) {
  const server = createServer({ MOTIONBASE_CATALOG_ONLY: req.agent?.catalogOnly, MOTIONBASE_URL: baseUrl, MOTIONBASE_TOKEN: token, MOTIONBASE_PUBLIC_URL: publicBase })
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => { transport.close(); server.close() })
  await server.connect(transport)
  await transport.handleRequest(req, res, req.body)
}
