/**
 * The OAuth endpoints and discovery documents, on top of `SingleUserAuthServer`.
 *
 *   GET  /.well-known/oauth-authorization-server     RFC 8414 metadata (advertises CIMD)
 *   GET  /.well-known/oauth-protected-resource[/mcp] RFC 9728 metadata for the MCP endpoint
 *   GET|POST /authorize                              consent screen and password check
 *   POST /token                                      authorization_code (PKCE S256) and refresh_token grants
 *   POST /register                                   RFC 7591 Dynamic Client Registration (deprecated, kept)
 *   POST /revoke                                     RFC 7009 token revocation
 *
 * The MCP SDK's v1 authorization-server helpers were frozen into a deprecated
 * package in v2 ("use a dedicated OAuth server"); a single-user server needs
 * only this much, so it lives here, where it can also support Client ID
 * Metadata Documents.
 */

import express, { type Request, type RequestHandler, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MCP_SCOPE, type OAuthClient, type SingleUserAuthServer } from './provider.js';

export interface AuthRouterOptions {
  server: SingleUserAuthServer;
  /** The public base URL; the issuer identifier. */
  issuerUrl: URL;
  resourceName: string;
  /** Set to false in tests. */
  rateLimits?: boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (requested === registered) return true;
  let req: URL;
  let reg: URL;
  try {
    req = new URL(requested);
    reg = new URL(registered);
  } catch {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(req.hostname) || !LOOPBACK_HOSTS.has(reg.hostname)) return false;
  return req.protocol === reg.protocol && req.hostname === reg.hostname && req.pathname === reg.pathname && req.search === reg.search;
}

/** The serialized value without a fragment and without one trailing slash, as RFC 8707 resource values are compared. */
function comparableResource(value: string): string {
  const hash = value.indexOf('#');
  return (hash === -1 ? value : value.slice(0, hash)).replace(/\/$/, '');
}

const redirectUriSchema = z.string().refine(value => {
  try {
    const u = new URL(value);
    if (u.hash) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname)) || /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$/.test(u.protocol);
  } catch {
    return false;
  }
}, 'redirect_uris must be https URLs, http loopback URLs or private-use (reverse-domain) scheme URLs, without a fragment');

/** RFC 7591 registration request: only what this server uses, unknown fields dropped. */
const RegistrationSchema = z
  .object({
    redirect_uris: z.array(redirectUriSchema).min(1).max(20),
    token_endpoint_auth_method: z.enum(['none', 'client_secret_post']).optional(),
    grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])).optional(),
    response_types: z.array(z.literal('code')).optional(),
    application_type: z.enum(['native', 'web']).optional(),
    client_name: z.string().max(200).optional(),
    client_uri: z.url().max(2000).optional(),
    scope: z.string().max(200).optional(),
  })
  .strip();

function sendOAuthError(res: Response, error: unknown): void {
  if (error instanceof OAuthError) {
    const status = error.code === OAuthErrorCode.ServerError ? 500 : error.code === OAuthErrorCode.InvalidClient ? 401 : 400;
    res.status(status).json(error.toResponseObject());
    return;
  }
  console.error('[auth] unexpected error:', error);
  res.status(500).json(new OAuthError(OAuthErrorCode.ServerError, 'Internal Server Error').toResponseObject());
}

function limiter(enabled: boolean, windowMs: number, limit: number, extra: Parameters<typeof rateLimit>[0] = {}): RequestHandler {
  if (!enabled) return (_req, _res, next) => next();
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: new OAuthError(OAuthErrorCode.TemporarilyUnavailable, 'Too many requests, try again later').toResponseObject(),
    ...extra,
  });
}

function stringParam(source: unknown, name: string): string | undefined {
  const value = (source as Record<string, unknown> | undefined)?.[name];
  return typeof value === 'string' ? value : undefined;
}

export function authRouter({ server, issuerUrl, resourceName, rateLimits = true }: AuthRouterOptions): Router {
  const router = express.Router();
  const issuer = issuerUrl.href;
  const endpoint = (path: string) => new URL(path, issuerUrl).href;
  const resource = server.resource.href;

  const authorizationServerMetadata = {
    issuer,
    authorization_endpoint: endpoint('/authorize'),
    token_endpoint: endpoint('/token'),
    registration_endpoint: endpoint('/register'),
    revocation_endpoint: endpoint('/revoke'),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    scopes_supported: [MCP_SCOPE],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
  const protectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [MCP_SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: resourceName,
  };

  const metadata = (body: object): RequestHandler => (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json(body);
  };
  router.get('/.well-known/oauth-authorization-server', metadata(authorizationServerMetadata));
  // RFC 9728 path-suffixed location for the /mcp resource, plus the root location clients fall back to.
  const resourcePath = new URL(resource).pathname.replace(/\/$/, '');
  router.get(`/.well-known/oauth-protected-resource${resourcePath}`, metadata(protectedResourceMetadata));
  if (resourcePath !== '') router.get('/.well-known/oauth-protected-resource', metadata(protectedResourceMetadata));

  /** Looks up and authenticates the client of a token or revocation request (client_secret_post, or none for public clients). */
  async function authenticateClient(req: Request): Promise<OAuthClient> {
    const clientId = stringParam(req.body, 'client_id');
    if (!clientId) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'client_id is required');
    const client = await server.getClient(clientId);
    if (!client) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Invalid client_id');
    if (client.client_secret) {
      const secret = stringParam(req.body, 'client_secret');
      if (!secret) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Client secret is required');
      if (!server.clientSecretMatches(client, secret)) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Invalid client_secret');
    }
    return client;
  }

  // --- /authorize ----------------------------------------------------------
  // Generous for page loads; failed password attempts get their own, much tighter budget.
  const authorizeLimit = limiter(rateLimits, 15 * 60_000, 100);
  const passwordLimit = limiter(rateLimits, 15 * 60_000, 10, { skipSuccessfulRequests: true });
  router.all('/authorize', authorizeLimit, express.urlencoded({ extended: false, limit: '16kb' }), (req, res, next) => {
    if (req.method === 'POST' && typeof req.body?.password === 'string') return passwordLimit(req, res, next);
    next();
  }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.status(405).set('Allow', 'GET, POST').end();
      return;
    }
    const params = req.method === 'POST' ? req.body : req.query;

    // Until the client and its redirect URI are known good, errors are shown here, never redirected.
    let client: OAuthClient;
    let redirectUri: string;
    let redirectUriGiven = false;
    try {
      const clientId = stringParam(params, 'client_id');
      if (!clientId) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'client_id is required');
      const found = await server.getClient(clientId);
      if (!found) throw new OAuthError(OAuthErrorCode.InvalidClient, 'Unknown client_id, or its metadata document could not be used');
      client = found;
      const requested = stringParam(params, 'redirect_uri');
      if (requested !== undefined) {
        if (!client.redirect_uris.some(registered => redirectUriMatches(requested, registered))) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'Unregistered redirect_uri');
        redirectUri = requested;
        redirectUriGiven = true;
      } else if (client.redirect_uris.length === 1) {
        redirectUri = client.redirect_uris[0]!;
      } else {
        throw new OAuthError(OAuthErrorCode.InvalidRequest, 'redirect_uri must be specified when the client has several');
      }
    } catch (error) {
      sendOAuthError(res, error);
      return;
    }

    const state = stringParam(params, 'state');
    const fail = (code: OAuthErrorCode, message: string) => {
      const url = new URL(redirectUri);
      url.searchParams.set('error', code);
      url.searchParams.set('error_description', message);
      if (state !== undefined) url.searchParams.set('state', state);
      url.searchParams.set('iss', issuer);
      res.redirect(302, url.href);
    };

    if (stringParam(params, 'response_type') !== 'code') return fail(OAuthErrorCode.UnsupportedResponseType, 'response_type must be "code"');
    const codeChallenge = stringParam(params, 'code_challenge');
    if (!codeChallenge || !/^[A-Za-z0-9\-._~]{43,128}$/.test(codeChallenge)) return fail(OAuthErrorCode.InvalidRequest, 'A PKCE code_challenge is required');
    if (stringParam(params, 'code_challenge_method') !== 'S256') return fail(OAuthErrorCode.InvalidRequest, 'code_challenge_method must be S256');

    const scope = stringParam(params, 'scope');
    const asked = scope ? scope.split(' ').filter(Boolean) : [];
    const scopes = asked.length > 0 ? asked : [MCP_SCOPE];
    if (scopes.some(s => s !== MCP_SCOPE)) return fail(OAuthErrorCode.InvalidScope, `The only scope is "${MCP_SCOPE}"`);

    // This server protects exactly one resource; a token for anything else is refused up front.
    const requestedResource = stringParam(params, 'resource');
    if (requestedResource !== undefined && comparableResource(requestedResource) !== comparableResource(resource)) {
      return fail(OAuthErrorCode.InvalidTarget, `This server only issues tokens for ${resource}`);
    }

    try {
      server.authorize(client, { redirectUri, redirectUriGiven, codeChallenge, scopes, state, resource }, req, res, issuer);
    } catch (error) {
      console.error('[auth] authorize failed:', error);
      fail(OAuthErrorCode.ServerError, 'Internal Server Error');
    }
  });

  // Browser-hosted clients (the MCP Inspector, web apps) call these endpoints cross-origin.
  // They carry no cookies and authenticate in the body, so a wildcard origin is safe.
  const cors: RequestHandler = (req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.status(204).end();
      return;
    }
    next();
  };
  router.options(['/token', '/register', '/revoke'], cors);

  // --- /token --------------------------------------------------------------
  router.post('/token', cors, limiter(rateLimits, 15 * 60_000, 50), express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    try {
      const client = await authenticateClient(req);
      const grantType = stringParam(req.body, 'grant_type');
      const resourceParam = stringParam(req.body, 'resource');
      const requestedResource = resourceParam === undefined ? undefined : comparableResource(resourceParam) === comparableResource(resource) ? resource : resourceParam;
      if (grantType === 'authorization_code') {
        const code = stringParam(req.body, 'code');
        const verifier = stringParam(req.body, 'code_verifier');
        if (!code || !verifier) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'code and code_verifier are required');
        res.json(server.exchangeAuthorizationCode(client, code, verifier, stringParam(req.body, 'redirect_uri'), requestedResource));
        return;
      }
      if (grantType === 'refresh_token') {
        const refreshToken = stringParam(req.body, 'refresh_token');
        if (!refreshToken) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'refresh_token is required');
        const scope = stringParam(req.body, 'scope');
        res.json(server.exchangeRefreshToken(client, refreshToken, scope ? scope.split(' ').filter(Boolean) : undefined, requestedResource));
        return;
      }
      throw new OAuthError(OAuthErrorCode.UnsupportedGrantType, 'grant_type must be authorization_code or refresh_token');
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  // --- /register (DCR) -------------------------------------------------------
  router.post('/register', cors, limiter(rateLimits, 60 * 60_000, 20), express.json({ limit: '16kb' }), (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const parsed = RegistrationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_client_metadata', error_description: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ') });
      return;
    }
    const meta = parsed.data;
    if (meta.grant_types && !meta.grant_types.includes('authorization_code')) {
      res.status(400).json({ error: 'invalid_client_metadata', error_description: 'grant_types must include authorization_code' });
      return;
    }
    res.status(201).json(server.registerClient(meta));
  });

  // --- /revoke -------------------------------------------------------------
  router.post('/revoke', cors, limiter(rateLimits, 15 * 60_000, 50), express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const client = await authenticateClient(req);
      const token = stringParam(req.body, 'token');
      if (!token) throw new OAuthError(OAuthErrorCode.InvalidRequest, 'token is required');
      server.revokeToken(client, token);
      res.status(200).json({});
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  return router;
}
