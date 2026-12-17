import { Router } from 'express'
import { config } from '../config.js'
import { publicBase } from '../services/publicUrl.js'
import { agentAuth } from '../middleware/agentAuth.js'
import { handleMcpHttp } from '../../../mcp/http.js'

// MCP over streamable HTTP at /mcp, same bearer tokens as the Agent API. The MCP server code lives in /mcp,
// next to backend/ both in the repo and in the Docker image (/app/backend and /app/mcp).

const router = Router()

router.post('/', agentAuth, async (req, res, next) => {
  try {
    const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')[1]
    await handleMcpHttp(req, res, { baseUrl: `http://127.0.0.1:${config.port}`, token, publicBase: publicBase(req) })
  } catch (err) {
    if (res.headersSent) return
    next(err)
  }
})

// Stateless server: no SSE stream to open and no session to close.
const notAllowed = (req, res) => res.status(405).set('Allow', 'POST').json({
  jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. POST JSON-RPC to /mcp.' }, id: null,
})
router.get('/', notAllowed)
router.delete('/', notAllowed)

export default router
