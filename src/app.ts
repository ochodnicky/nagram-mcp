/**
 * The HTTP application: the MCP endpoint plus the OAuth 2.1 authorization
 * server the connector flows need. Built by a function so tests can run it on
 * a random port with a stub diary client.
 *
 *   /mcp                                        the MCP endpoint (bearer-protected)
 *   /.well-known/oauth-protected-resource/mcp   RFC 9728 discovery
 *   /.well-known/oauth-authorization-server     RFC 8414 discovery
 *   /authorize /token /register /revoke         OAuth endpoints (auth/router.ts)
 *   GET /healthz                                liveness, unauthenticated
 *
 * Protocol revisions: the SDK's `createMcpHandler` serves 2026-07-28 requests
 * (stateless, `server/discover`, per-request `_meta`) and falls back to
 * stateless serving for 2025-era clients that still send `initialize`. Each
 * HTTP request gets a fresh server instance from `buildServer`, so a redeploy
 * can never strand a session.
 */

import { readFileSync } from 'node:fs';
import express, { type Express } from 'express';
import { requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, getOAuthProtectedResourceMetadataUrl, McpServer } from '@modelcontextprotocol/server';
import type { NagramClient } from './nagram/client.js';
import { registerPrompts } from './mcp/prompts.js';
import { registerTools } from './mcp/tools.js';
import { MCP_SCOPE, type SingleUserAuthServer } from './auth/provider.js';
import { authRouter } from './auth/router.js';

/** The package version, reported to clients as the server version. */
export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export const SERVER_INSTRUCTIONS =
  "Logs food into the user's NaGram (nagram.cz) diary and reads it back. The food database is Czech: search with Czech terms. " +
  'Dates are yyyy-MM-dd. Every food is measured in g, ml or piece: search_food says which, and log_food needs the amount in exactly that unit ("3 eggs" = amount 3, unit piece), portions of the default portion, or serving with count when the food lists that serving (slice, piece, scoop...). ' +
  'For "my favourite ..." or "my usual ..." call list_my_foods first. A dish that is not in the database: create_own_food / log_custom_food. ' +
  'What they ate: get_day (one day, with goals, remaining amounts and water), get_diary_range (a few days), get_nutrient_ranking (top sources); trends over weeks: get_stats_range and get_body_history. ' +
  'Recipes: search_recipes / get_recipe / log_recipe (the public catalogue); the user\'s own saved meals (their own recipes) are list_my_meals / log_my_meal, created with create_my_meal (foods and amounts) or save_meal_from_diary. The user\'s own full recipes (ingredients plus steps, "Mnou vytvořené") are list_my_recipes / create_my_recipe / update_my_recipe / delete_my_recipe and are logged with log_recipe. ' +
  'Goals: get_goals first, update_goals only after the user agrees. ' +
  'Every tool that is not read-only writes to the real diary or settings: confirm first when anything is ambiguous, and never retry a write blindly — check with get_day first. ' +
  'copy_day REPLACES the target day; delete_day and replace: true are irreversible, so ask before using them.';

/** One MCP server instance with every tool and prompt; the HTTP handler builds one per request. */
export function buildServer(nagram: NagramClient): McpServer {
  const server = new McpServer(
    {
      name: 'nagram',
      title: 'NaGram',
      version: VERSION,
      websiteUrl: 'https://github.com/ochodnicky/nagram-mcp',
    },
    {
      instructions: SERVER_INSTRUCTIONS,
      // The tool and prompt lists only change with a deploy; let 2026-07-28 clients cache them for an hour.
      cacheHints: { 'tools/list': { ttlMs: 3_600_000, cacheScope: 'public' }, 'prompts/list': { ttlMs: 3_600_000, cacheScope: 'public' } },
    },
  );
  registerTools(server, nagram);
  registerPrompts(server);
  return server;
}

export interface AppOptions {
  nagram: NagramClient;
  auth: SingleUserAuthServer;
  publicUrl: URL;
  /** Set to false in tests. */
  rateLimits?: boolean;
}

export function createApp({ nagram, auth, publicUrl, rateLimits = true }: AppOptions): Express {
  const mcpEndpoint = auth.resource;
  const app = express();
  app.disable('x-powered-by');
  // Trust exactly one hop — our own nginx — and no further. `true` would trust
  // any X-Forwarded-For the caller sends, letting an attacker mint a fresh
  // rate-limit bucket per request and defeat brute-force protection on
  // /authorize. nginx overwrites that header with Cloudflare's verified client
  // IP, so this resolves to the real caller.
  app.set('trust proxy', 1);

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok', version: VERSION, endpoint: mcpEndpoint.href });
  });

  app.use(authRouter({ server: auth, issuerUrl: publicUrl, resourceName: 'NaGram food logging', rateLimits }));

  /**
   * The MCP spec requires Origin validation to defend against DNS rebinding.
   * Browsers set Origin; the connectors' server-side fetches do not, so only
   * reject an Origin that is present and foreign.
   */
  const checkOrigin: express.RequestHandler = (req, res, next) => {
    const origin = req.get('origin');
    if (origin !== undefined && origin !== publicUrl.origin) {
      res.status(403).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Forbidden origin' } });
      return;
    }
    next();
  };

  const requireAuth = requireBearerAuth({
    verifier: auth,
    requiredScopes: [MCP_SCOPE],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpEndpoint),
    expectedResource: mcpEndpoint,
  });

  const mcp = toNodeHandler(
    createMcpHandler(() => buildServer(nagram), {
      onerror: error => console.error('[mcp] request failed:', error),
    }),
  );

  // GET and DELETE (2025-era streams and session teardown) are answered 405 by the handler itself.
  app.all(new URL(mcpEndpoint).pathname, checkOrigin, requireAuth, express.json({ limit: '1mb' }), (req, res) => {
    void mcp(req, res, req.body);
  });

  // A body express.json cannot parse gets a JSON-RPC parse error, not Express's HTML error page.
  app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(error);
    const status = (error as { status?: number }).status;
    if ((error as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (status === 413) {
      res.status(413).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } });
      return;
    }
    console.error('[http] unhandled error:', error);
    res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal server error' } });
  });

  return app;
}
