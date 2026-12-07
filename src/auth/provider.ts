/**
 * A minimal single-user OAuth 2.1 authorization server: the storage and the
 * decisions. `router.ts` puts it on HTTP.
 *
 * The MCP spec makes this server an OAuth resource server, and the connector
 * flows (Claude, ChatGPT, Codex) drive the full authorization-code + PKCE
 * dance. We are the only user, so "authorization" is: prove you know
 * MCP_AUTH_PASSWORD in a browser, once, and get a token.
 *
 * Clients arrive in one of two ways:
 *  - Client ID Metadata Documents (the spec's recommended way): the client_id
 *    is an https URL and the document there is the registration (cimd.ts);
 *  - Dynamic Client Registration (deprecated by the 2026-07-28 revision, kept
 *    for clients that have not moved yet): POST /register stores the client.
 *
 * Tokens are stored only as SHA-256 hashes, so a leaked state file does not
 * leak working tokens.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import { type AuthInfo, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { type CimdClient, CimdResolver, isCimdClientId } from './cimd.js';
import { JsonStore } from './store.js';

const ACCESS_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30;
const CODE_TTL_MS = 60_000;
/** Registered (DCR) clients kept at most; the oldest ones without a live token go first. */
export const MAX_REGISTERED_CLIENTS = 50;
export const MCP_SCOPE = 'nagram:log';

/** A client as the authorization server sees it, however it was registered. */
export interface OAuthClient {
  client_id: string;
  /** Stored clients: tokenKey() of the secret, never the secret itself. */
  client_secret?: string;
  client_secret_expires_at?: number;
  client_id_issued_at?: number;
  client_name?: string;
  client_uri?: string;
  redirect_uris: string[];
  token_endpoint_auth_method?: string;
  grant_types?: string[];
  response_types?: string[];
  application_type?: string;
  scope?: string;
  /** How the client is known: a stored registration or a fetched metadata document. */
  source: 'dcr' | 'cimd';
}

export interface OAuthTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export interface AuthorizationParams {
  redirectUri: string;
  /** Whether the client named redirect_uri in the request (then the token request must repeat it, RFC 6749 §4.1.3). */
  redirectUriGiven: boolean;
  codeChallenge: string;
  scopes: string[];
  state?: string;
  resource: string;
}

interface PendingCode {
  clientId: string;
  codeChallenge: string;
  redirectUri: string;
  redirectUriGiven: boolean;
  resource: string;
  scopes: string[];
  expiresAt: number;
}

interface IssuedToken {
  clientId: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
}

type StoredClient = Omit<OAuthClient, 'source'>;

interface PersistedState {
  /** 2: token maps are keyed by SHA-256 of the token and client secrets are SHA-256 too. Absent: version 1, raw values. */
  version?: number;
  clients: Record<string, StoredClient>;
  accessTokens: Record<string, IssuedToken>;
  refreshTokens: Record<string, IssuedToken>;
}

// No version here: the store merges this under the file's contents, and a version-1 file must stay recognisable.
const EMPTY_STATE: PersistedState = { clients: {}, accessTokens: {}, refreshTokens: {} };

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

/** The key a token is stored under. */
export function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('base64url');
}

/** Constant-time comparison that tolerates differing lengths. */
export function secretMatches(supplied: string, expected: string): boolean {
  const a = createHash('sha256').update(supplied).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b) && supplied.length === expected.length;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) must equal the challenge. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash('sha256').update(verifier).digest('base64url');
  return computed.length === challenge.length && timingSafeEqual(Buffer.from(computed), Buffer.from(challenge));
}

export class SingleUserAuthServer {
  private readonly store: JsonStore<PersistedState>;
  /** Authorization codes are short-lived; losing them on restart is fine. */
  private readonly pendingCodes = new Map<string, PendingCode>();

  constructor(
    private readonly loginPassword: string,
    stateFile: string,
    /** The MCP endpoint: the one resource tokens are issued for. */
    readonly resource: URL,
    private readonly cimd: CimdResolver = new CimdResolver(),
  ) {
    this.store = new JsonStore(stateFile, EMPTY_STATE);
    this.migrate();
  }

  /**
   * Version 1 state stored raw tokens as keys and sometimes no resource. Hash
   * the keys and bind every token to this server's resource, so tokens issued
   * before the upgrade keep working.
   */
  private migrate(): void {
    if (this.store.read().version === 2) return;
    this.store.update(state => {
      const rehash = (map: Record<string, IssuedToken>) =>
        Object.fromEntries(Object.entries(map).map(([token, record]) => [tokenKey(token), { ...record, resource: record.resource ?? this.resource.href }]));
      state.accessTokens = rehash(state.accessTokens ?? {});
      state.refreshTokens = rehash(state.refreshTokens ?? {});
      for (const client of Object.values(state.clients ?? {})) if (client.client_secret) client.client_secret = tokenKey(client.client_secret);
      state.version = 2;
    });
    console.log('[auth] state file migrated to hashed tokens');
  }

  // -------------------------------------------------------------------------
  // Clients
  // -------------------------------------------------------------------------

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    if (isCimdClientId(clientId)) {
      const doc: CimdClient | undefined = await this.cimd.resolve(clientId);
      return doc ? { ...doc, source: 'cimd' } : undefined;
    }
    const clients = this.store.read().clients;
    // hasOwn guards all state lookups: keys arrive from the network, and
    // "__proto__" or "constructor" would otherwise return a truthy non-record.
    return Object.hasOwn(clients, clientId) ? { ...clients[clientId]!, source: 'dcr' } : undefined;
  }

  /** Stores a DCR registration (already validated by the router) and returns it with its id and, for a confidential client, a secret. */
  registerClient(metadata: Omit<StoredClient, 'client_id' | 'client_secret' | 'client_id_issued_at' | 'client_secret_expires_at'>): StoredClient {
    const isPublic = metadata.token_endpoint_auth_method === 'none';
    const secret = isPublic ? undefined : randomBytes(32).toString('hex');
    const client: StoredClient = {
      ...metadata,
      client_id: randomUUID(),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(secret === undefined ? {} : { client_secret: secret, client_secret_expires_at: 0 }),
    };
    // Like tokens, the secret is kept only as a hash; the registration response is the one time it is shown.
    const stored: StoredClient = secret === undefined ? client : { ...client, client_secret: tokenKey(secret) };
    this.store.update(state => {
      state.clients[client.client_id] = stored;
      this.pruneClients(state);
    });
    return client;
  }

  /** Keeps the registered clients under MAX_REGISTERED_CLIENTS, dropping the oldest, preferring those without a live token. */
  private pruneClients(state: PersistedState): void {
    const ids = Object.keys(state.clients);
    if (ids.length <= MAX_REGISTERED_CLIENTS) return;
    const live = new Set([...Object.values(state.accessTokens), ...Object.values(state.refreshTokens)].map(t => t.clientId));
    const byAge = ids.sort((a, b) => (state.clients[a]!.client_id_issued_at ?? 0) - (state.clients[b]!.client_id_issued_at ?? 0));
    const order = [...byAge.filter(id => !live.has(id)), ...byAge.filter(id => live.has(id))];
    for (const id of order.slice(0, ids.length - MAX_REGISTERED_CLIENTS)) delete state.clients[id];
  }

  /** True when `supplied` is the secret issued to this confidential client. */
  clientSecretMatches(client: OAuthClient, supplied: string): boolean {
    return client.client_secret !== undefined && secretMatches(tokenKey(supplied), client.client_secret);
  }

  // -------------------------------------------------------------------------
  // Authorization
  // -------------------------------------------------------------------------

  /**
   * Renders the consent screen, then (on POST with the right password) mints an
   * authorization code and redirects back to the client. Returns without
   * redirecting when the page was (re)rendered.
   */
  authorize(client: OAuthClient, params: AuthorizationParams, req: Request, res: Response, issuer: string): void {
    const supplied = typeof req.body?.password === 'string' ? req.body.password : null;
    // No form-action: Chromium applies it to the redirect that follows the form post, which
    // would block the hop back to the client (claude.ai, a loopback port, an app scheme).
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (supplied === null) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(this.consentPage(client, params, null));
      return;
    }
    if (!secretMatches(supplied, this.loginPassword)) {
      res.status(401).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(this.consentPage(client, params, 'Incorrect password.'));
      return;
    }

    const code = newToken();
    this.pendingCodes.set(code, {
      clientId: client.client_id,
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      redirectUriGiven: params.redirectUriGiven,
      resource: params.resource,
      scopes: params.scopes,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    for (const [key, pending] of this.pendingCodes) if (pending.expiresAt < Date.now()) this.pendingCodes.delete(key);

    const redirect = new URL(params.redirectUri);
    redirect.searchParams.set('code', code);
    if (params.state !== undefined) redirect.searchParams.set('state', params.state);
    // RFC 9207: name the issuer, so a client talking to several servers cannot be fooled by a mix-up.
    redirect.searchParams.set('iss', issuer);
    res.redirect(302, redirect.href);
  }

  exchangeAuthorizationCode(client: OAuthClient, code: string, codeVerifier: string, redirectUri: string | undefined, resource: string | undefined): OAuthTokens {
    const pending = this.pendingCodes.get(code);
    this.pendingCodes.delete(code);
    if (!pending || pending.clientId !== client.client_id) throw new OAuthError(OAuthErrorCode.InvalidGrant, 'Unknown or expired authorization code');
    if (Date.now() > pending.expiresAt) throw new OAuthError(OAuthErrorCode.InvalidGrant, 'Authorization code has expired');
    if (!pkceMatches(codeVerifier, pending.codeChallenge)) throw new OAuthError(OAuthErrorCode.InvalidGrant, 'code_verifier does not match the challenge');
    if (pending.redirectUriGiven ? redirectUri !== pending.redirectUri : redirectUri !== undefined && redirectUri !== pending.redirectUri) {
      throw new OAuthError(OAuthErrorCode.InvalidGrant, 'redirect_uri must repeat the one in the authorization request');
    }
    // RFC 8707: the token is bound to the resource it was requested for.
    if (resource !== undefined && resource !== pending.resource) throw new OAuthError(OAuthErrorCode.InvalidTarget, 'resource does not match the authorization request');
    return this.issueTokens(client.client_id, pending.scopes, pending.resource);
  }

  exchangeRefreshToken(client: OAuthClient, refreshToken: string, scopes: string[] | undefined, resource: string | undefined): OAuthTokens {
    const key = tokenKey(refreshToken);
    const refreshTokens = this.store.read().refreshTokens;
    const record = Object.hasOwn(refreshTokens, key) ? refreshTokens[key] : undefined;
    if (!record || record.clientId !== client.client_id) throw new OAuthError(OAuthErrorCode.InvalidGrant, 'Unknown refresh token');
    if (Date.now() > record.expiresAt) {
      this.store.update(state => {
        delete state.refreshTokens[key];
      });
      throw new OAuthError(OAuthErrorCode.InvalidGrant, 'Refresh token has expired');
    }
    // A malformed request is refused before the token is spent, so a client bug does not cost the grant.
    // The grant's scopes are fixed at authorization; a refresh can narrow them but never widen them.
    if (scopes && scopes.some(s => !record.scopes.includes(s))) throw new OAuthError(OAuthErrorCode.InvalidScope, 'A refresh cannot add scopes');
    const bound = record.resource ?? this.resource.href;
    if (resource !== undefined && resource !== bound) throw new OAuthError(OAuthErrorCode.InvalidTarget, 'resource does not match the original grant');
    // Rotate: the presented refresh token is single-use.
    this.store.update(state => {
      delete state.refreshTokens[key];
    });
    return this.issueTokens(client.client_id, scopes ?? record.scopes, bound);
  }

  /** For the bearer middleware: who the token belongs to. Throws invalid_token when it is unknown or expired. */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const key = tokenKey(token);
    const accessTokens = this.store.read().accessTokens;
    const record = Object.hasOwn(accessTokens, key) ? accessTokens[key] : undefined;
    if (!record) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown access token');
    if (Date.now() > record.expiresAt) {
      this.store.update(state => {
        delete state.accessTokens[key];
      });
      throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token has expired');
    }
    return {
      token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt / 1000),
      resource: new URL(record.resource ?? this.resource.href),
    };
  }

  /** RFC 7009: revokes the token if it belongs to the calling client; unknown tokens are silently accepted. */
  revokeToken(client: OAuthClient, token: string): void {
    const key = tokenKey(token);
    this.store.update(state => {
      if (state.accessTokens[key]?.clientId === client.client_id) delete state.accessTokens[key];
      if (state.refreshTokens[key]?.clientId === client.client_id) delete state.refreshTokens[key];
    });
  }

  private issueTokens(clientId: string, scopes: string[], resource: string): OAuthTokens {
    const accessToken = newToken();
    const refreshToken = newToken();
    const expiresAt = Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000;

    this.store.update(state => {
      state.accessTokens[tokenKey(accessToken)] = { clientId, scopes, resource, expiresAt };
      // Refresh tokens outlive access tokens; give them a generous window.
      state.refreshTokens[tokenKey(refreshToken)] = { clientId, scopes, resource, expiresAt: expiresAt + ACCESS_TOKEN_TTL_SECONDS * 1000 };
      // Opportunistically drop anything already expired.
      const now = Date.now();
      for (const [k, v] of Object.entries(state.accessTokens)) if (v.expiresAt < now) delete state.accessTokens[k];
      for (const [k, v] of Object.entries(state.refreshTokens)) if (v.expiresAt < now) delete state.refreshTokens[k];
    });

    return { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refreshToken, scope: scopes.join(' ') };
  }

  private consentPage(client: OAuthClient, params: AuthorizationParams, error: string | null): string {
    const hidden = (name: string, value: string | undefined) => (value === undefined ? '' : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`);
    const redirectHost = new URL(params.redirectUri).host;
    // A DCR name is whatever the registering party typed; a CIMD client is vouched for by the host serving its document.
    const who =
      client.source === 'cimd'
        ? `<strong>${escapeHtml(client.client_name ?? new URL(client.client_id).host)}</strong> (identity published at ${escapeHtml(new URL(client.client_id).host)})`
        : `<strong>${escapeHtml(client.client_name ?? client.client_id)}</strong> (self-declared name)`;

    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to NaGram food logging</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 4rem auto; padding: 0 1.25rem; line-height: 1.5; }
  h1 { font-size: 1.25rem; margin-bottom: .25rem; }
  p { color: #666; margin-top: 0; }
  label { display: block; font-weight: 600; margin: 1.5rem 0 .35rem; }
  input[type=password] { width: 100%; padding: .6rem .7rem; font-size: 1rem; border: 1px solid #999; border-radius: .4rem; box-sizing: border-box; }
  button { margin-top: 1rem; width: 100%; padding: .65rem; font-size: 1rem; font-weight: 600; border: 0; border-radius: .4rem; background: #b5540b; color: #fff; cursor: pointer; }
  .error { background: #fdecea; color: #8a1c12; padding: .6rem .75rem; border-radius: .4rem; margin-top: 1rem; }
  .client { font-size: .85rem; color: #777; margin-top: 1.5rem; border-top: 1px solid #ddd; padding-top: .75rem; }
</style></head><body>
<h1>Connect to your food diary</h1>
<p>This grants access to read and change your nagram.cz diary.</p>
${error ? `<div class="error">${escapeHtml(error)}</div>` : ''}
<form method="POST">
  ${hidden('client_id', client.client_id)}
  ${hidden('redirect_uri', params.redirectUri)}
  ${hidden('code_challenge', params.codeChallenge)}
  ${hidden('code_challenge_method', 'S256')}
  ${hidden('state', params.state)}
  ${hidden('scope', params.scopes.join(' '))}
  ${hidden('resource', params.resource)}
  ${hidden('response_type', 'code')}
  <label for="password">Access password</label>
  <input type="password" id="password" name="password" autocomplete="current-password" autofocus required>
  <button type="submit">Authorize</button>
</form>
<div class="client">Requested by ${who}.<br>After you authorize, you will be sent to <strong>${escapeHtml(redirectHost)}</strong>. Only continue if you started this connection yourself.</div>
</body></html>`;
  }
}
