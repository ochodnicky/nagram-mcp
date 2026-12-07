/**
 * The whole HTTP app on a random port: OAuth discovery, client registration
 * (DCR and CIMD), the authorization-code + PKCE flow, refresh, revocation, and
 * MCP calls from a 2025-era client and a 2026-07-28 client. The diary client
 * is a stub; nothing leaves the machine.
 */

import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp, VERSION } from './app.js';
import { CimdResolver } from './auth/cimd.js';
import { MAX_REGISTERED_CLIENTS, SingleUserAuthServer, tokenKey } from './auth/provider.js';
import type { NagramClient } from './nagram/client.js';

const PASSWORD = 'correct horse battery staple';
const CIMD_ID = 'https://cimd-client.example.com/meta.json';
const CIMD_REDIRECT = 'https://cimd-client.example.com/callback';

let base: string;
let mcpUrl: URL;
let close: () => void;
let stateFile: string;
let auth: SingleUserAuthServer;

const stubNagram = {
  getDayWithGoals: async (date: string) => ({ goals_source: 'day', day: {
    date,
    exists: true,
    meals: [
      {
        meal_id: 'm1',
        meal_type: 'Breakfast',
        entries: [
          {
            entry_id: 'e1', kind: 'food', item_id: 'f1', name: 'Test skyr', amount: 200, unit: 'g',
            nutrients: { kcal: 130, protein: 22, carbohydrates: 8, fat: 0.4, fiber: null, sugars: 8, saturated_fat: 0.2, salt: 0.2 },
            approximate: false, sub_food_category: null,
          },
        ],
      },
    ],
    goals: { kcal: 2000, kilojoules: 8368, protein: 150, carbohydrates: 200, fat: 60, fiber: 30, sugars: 50, saturated_fat: 20, salt: 5 },
    note: null, water_goal_ml: 2000, water_logs: [], activities: [], calories_burned: null, basal_calories: null, weight: null,
  } }),
} as unknown as NagramClient;

/** A free local port, so the public URL (issuer, resource) can carry it before the app is built. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
    probe.on('error', reject);
  });
}

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nagram-mcp-app-'));
  stateFile = join(dir, 'oauth-state.json');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  mcpUrl = new URL('/mcp', base);
  const cimd = new CimdResolver(async url => ({
    status: 200,
    contentType: 'application/json',
    cacheControl: undefined,
    body: JSON.stringify({ client_id: url.href, client_name: 'CIMD Test Client', redirect_uris: [CIMD_REDIRECT], token_endpoint_auth_method: 'none' }),
  }));
  auth = new SingleUserAuthServer(PASSWORD, stateFile, mcpUrl, cimd);
  const app = createApp({ nagram: stubNagram, auth, publicUrl: new URL(base), rateLimits: false });
  const listening = await new Promise<Server>(resolve => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
  });
  close = () => {
    listening.closeAllConnections();
    listening.close();
  };
});

after(() => close());

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function form(path: string, body: Record<string, string>, headers: Record<string, string> = {}) {
  return fetch(new URL(path, base), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body),
    redirect: 'manual',
  });
}

/** Runs the browser half of the flow and returns the authorization code. */
async function authorize(clientId: string, redirectUri: string, challenge: string, extra: Record<string, string> = {}) {
  const params = { client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st4te', resource: mcpUrl.href, ...extra };
  const page = await fetch(`${base}/authorize?${new URLSearchParams(params)}`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, new RegExp(`sent to <strong>${new URL(redirectUri).host.replace(/\./g, '\\.')}</strong>`));
  const wrong = await form('/authorize', { ...params, password: 'nope' });
  assert.equal(wrong.status, 401);
  const ok = await form('/authorize', { ...params, password: PASSWORD });
  assert.equal(ok.status, 302);
  const location = new URL(ok.headers.get('location')!);
  assert.equal(location.searchParams.get('state'), 'st4te');
  assert.equal(location.searchParams.get('iss'), new URL(base).href, 'RFC 9207 iss must be on the callback');
  return location.searchParams.get('code')!;
}

async function registerDcr() {
  const res = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'DCR Test', redirect_uris: ['http://127.0.0.1:9999/callback'], token_endpoint_auth_method: 'none', application_type: 'native' }),
  });
  assert.equal(res.status, 201);
  return (await res.json()) as { client_id: string };
}

async function tokenFor(clientId: string, redirectUri: string) {
  const { verifier, challenge } = pkce();
  const code = await authorize(clientId, redirectUri, challenge);
  const res = await form('/token', { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: mcpUrl.href });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  return (await res.json()) as { access_token: string; refresh_token: string; scope: string };
}

test('publishes discovery documents that advertise CIMD, PKCE S256 and the iss parameter', async () => {
  const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  assert.equal(as['issuer'], new URL(base).href);
  assert.equal(as['client_id_metadata_document_supported'], true);
  assert.equal(as['authorization_response_iss_parameter_supported'], true);
  assert.deepEqual(as['code_challenge_methods_supported'], ['S256']);
  assert.ok((as['token_endpoint_auth_methods_supported'] as string[]).includes('none'));
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const pr = (await (await fetch(base + path)).json()) as Record<string, unknown>;
    assert.equal(pr['resource'], mcpUrl.href, path);
    assert.deepEqual(pr['authorization_servers'], [new URL(base).href]);
  }
});

test('an unauthenticated MCP request gets 401 with a pointer to the resource metadata', async () => {
  const res = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('a foreign Origin is refused before authentication', async () => {
  const res = await fetch(mcpUrl, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('DCR client: full flow, a 2025-era MCP client lists and calls tools', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:51234/callback'); // any loopback port matches
  assert.equal(tokens.scope, 'nagram:log');

  const client = new Client({ name: 'legacy-test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  assert.match(client.getNegotiatedProtocolVersion() ?? '', /^2025-/);
  assert.equal(client.getServerVersion()?.version, VERSION);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 36);
  const result = (await client.callTool({ name: 'get_day', arguments: { date: '2026-11-10' } })) as { structuredContent?: { date?: string; totals?: { kcal?: number } } };
  assert.equal(result.structuredContent?.date, '2026-11-10');
  assert.equal(result.structuredContent?.totals?.kcal, 130);
  await client.close();
});

test('CIMD client: a URL client_id works without registration, and a 2026-07-28 client discovers the server', async () => {
  const tokens = await tokenFor(CIMD_ID, CIMD_REDIRECT);
  const client = new Client({ name: 'modern-test', version: '0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl, { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  const { tools } = await client.listTools();
  assert.equal(tools.length, 36);
  assert.deepEqual(tools.map(t => t.name).slice(0, 3), ['search_food', 'get_food', 'find_food_by_barcode'], 'tools/list is in registration order');
  const result = (await client.callTool({ name: 'get_day', arguments: { date: '2026-11-10' } })) as { structuredContent?: { date?: string; totals?: { kcal?: number } } };
  assert.equal(result.structuredContent?.date, '2026-11-10');
  assert.equal(result.structuredContent?.totals?.kcal, 130);
  await client.close();
});

test('the authorization endpoint refuses unknown redirect URIs, other resources and other scopes', async () => {
  const { client_id } = await registerDcr();
  const { challenge } = pkce();
  const q = (extra: Record<string, string>) =>
    fetch(`${base}/authorize?${new URLSearchParams({ client_id, redirect_uri: 'http://127.0.0.1:9999/callback', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', ...extra })}`, { redirect: 'manual' });
  assert.equal((await q({ redirect_uri: 'https://evil.example.com/cb' })).status, 400, 'never redirect to an unregistered URI');
  const otherResource = await q({ resource: 'https://other.example.com/mcp' });
  assert.equal(new URL(otherResource.headers.get('location')!).searchParams.get('error'), 'invalid_target');
  const otherScope = await q({ scope: 'admin' });
  assert.equal(new URL(otherScope.headers.get('location')!).searchParams.get('error'), 'invalid_scope');
  const plain = await q({ code_challenge_method: 'plain' });
  assert.equal(new URL(plain.headers.get('location')!).searchParams.get('error'), 'invalid_request');
});

test('a wrong PKCE verifier burns the code', async () => {
  const { client_id } = await registerDcr();
  const redirect = 'http://127.0.0.1:9999/callback';
  const { verifier, challenge } = pkce();
  const code = await authorize(client_id, redirect, challenge);
  const bad = await form('/token', { grant_type: 'authorization_code', client_id, code, code_verifier: pkce().verifier, redirect_uri: redirect });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as { error: string }).error, 'invalid_grant');
  const retry = await form('/token', { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: redirect });
  assert.equal(retry.status, 400, 'the code is single-use even after a failed attempt');
});

test('refresh tokens rotate, and revocation only works for the owning client', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:9999/callback');
  const refreshed = await form('/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  const next = (await refreshed.json()) as { access_token: string };
  const reuse = await form('/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token });
  assert.equal(reuse.status, 400, 'a refresh token is single-use');

  const other = await registerDcr();
  await form('/revoke', { client_id: other.client_id, token: next.access_token });
  await auth.verifyAccessToken(next.access_token); // still valid: another client cannot revoke it
  await form('/revoke', { client_id, token: next.access_token });
  await assert.rejects(auth.verifyAccessToken(next.access_token));
});

test('tokens are stored hashed, never in the clear', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:9999/callback');
  const raw = readFileSync(stateFile, 'utf8');
  assert.ok(!raw.includes(tokens.access_token));
  assert.ok(!raw.includes(tokens.refresh_token));
  assert.ok(raw.includes(tokenKey(tokens.access_token)));
});

test('a version-1 state file is migrated: old tokens keep working', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nagram-mcp-migrate-'));
  const file = join(dir, 'oauth-state.json');
  const future = Date.now() + 86_400_000;
  writeFileSync(file, JSON.stringify({ clients: {}, accessTokens: { 'old-access': { clientId: 'c', scopes: ['nagram:log'], expiresAt: future } }, refreshTokens: {} }));
  const migrated = new SingleUserAuthServer(PASSWORD, file, mcpUrl);
  const info = await migrated.verifyAccessToken('old-access');
  assert.equal(info.resource?.href, mcpUrl.href);
  assert.ok(!readFileSync(file, 'utf8').includes('old-access'));
});

test('registered clients are capped, oldest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nagram-mcp-cap-'));
  const server = new SingleUserAuthServer(PASSWORD, join(dir, 's.json'), mcpUrl);
  const ids = Array.from({ length: MAX_REGISTERED_CLIENTS + 5 }, () => server.registerClient({ redirect_uris: ['https://x.example.com/cb'], token_endpoint_auth_method: 'none' }).client_id);
  const kept = JSON.parse(readFileSync(join(dir, 's.json'), 'utf8')).clients as Record<string, unknown>;
  assert.equal(Object.keys(kept).length, MAX_REGISTERED_CLIENTS);
  assert.ok(Object.hasOwn(kept, ids.at(-1)!));
});

test('GET on the MCP endpoint is answered 405 (no 2025 SSE stream)', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:9999/callback');
  const res = await fetch(mcpUrl, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: 'text/event-stream' } });
  assert.equal(res.status, 405);
});

test('a refresh with a bad scope or resource is refused without spending the refresh token', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:9999/callback');
  const badScope = await form('/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token, scope: 'nagram:log admin' });
  assert.equal(((await badScope.json()) as { error: string }).error, 'invalid_scope');
  const badResource = await form('/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token, resource: 'https://other.example.com/mcp' });
  assert.equal(((await badResource.json()) as { error: string }).error, 'invalid_target');
  const ok = await form('/token', { grant_type: 'refresh_token', client_id, refresh_token: tokens.refresh_token });
  assert.equal(ok.status, 200, 'the refresh token still works');
});

test('a token request must repeat the redirect_uri the authorization request named', async () => {
  const { client_id } = await registerDcr();
  const redirect = 'http://127.0.0.1:9999/callback';
  const { verifier, challenge } = pkce();
  const code = await authorize(client_id, redirect, challenge);
  const res = await form('/token', { grant_type: 'authorization_code', client_id, code, code_verifier: verifier });
  assert.equal(((await res.json()) as { error: string }).error, 'invalid_grant');
});

test('a confidential DCR client authenticates with its secret, which is stored only as a hash', async () => {
  const reg = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Web App', redirect_uris: ['https://app.example.com/cb'], token_endpoint_auth_method: 'client_secret_post' }),
  });
  const { client_id, client_secret } = (await reg.json()) as { client_id: string; client_secret: string };
  assert.ok(client_secret);
  assert.ok(!readFileSync(stateFile, 'utf8').includes(client_secret), 'the secret is not stored in the clear');
  const { verifier, challenge } = pkce();
  const code = await authorize(client_id, 'https://app.example.com/cb', challenge);
  const noSecret = await form('/token', { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: 'https://app.example.com/cb' });
  assert.equal(noSecret.status, 401);
  const { verifier: v2, challenge: c2 } = pkce();
  const code2 = await authorize(client_id, 'https://app.example.com/cb', c2);
  const ok = await form('/token', { grant_type: 'authorization_code', client_id, client_secret, code: code2, code_verifier: v2, redirect_uri: 'https://app.example.com/cb' });
  assert.equal(ok.status, 200);
});

test('browser clients get CORS on the token, registration and revocation endpoints', async () => {
  for (const path of ['/token', '/register', '/revoke']) {
    const pre = await fetch(base + path, { method: 'OPTIONS', headers: { origin: 'https://inspector.example.com', 'access-control-request-method': 'POST' } });
    assert.equal(pre.status, 204, path);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*', path);
  }
});

test('the consent page CSP has no form-action, which would block the redirect back to the client in Chromium', async () => {
  const { client_id } = await registerDcr();
  const page = await fetch(`${base}/authorize?${new URLSearchParams({ client_id, response_type: 'code', code_challenge: pkce().challenge, code_challenge_method: 'S256' })}`);
  assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /form-action/);
});

test('an unparseable MCP body gets a JSON-RPC parse error', async () => {
  const { client_id } = await registerDcr();
  const tokens = await tokenFor(client_id, 'http://127.0.0.1:9999/callback');
  const res = await fetch(mcpUrl, { method: 'POST', headers: { Authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as { error: { code: number } }).error.code, -32700);
});
