/**
 * Client ID Metadata Documents (CIMD).
 *
 * With CIMD a client's `client_id` is an https URL, and the document at that
 * URL is its registration: name, redirect URIs, auth method. The MCP spec
 * recommends it over Dynamic Client Registration since 2025-11-25, and the
 * 2026-07-28 revision deprecates DCR. Claude and Codex both use it when the
 * authorization server metadata advertises `client_id_metadata_document_supported`.
 *
 * Fetching a URL the caller chose is a server-side request forgery risk, so the
 * fetch is fenced in:
 *  - https only, default port, no credentials, no fragment, a real path;
 *  - every address the host name resolves to must be public — checked inside
 *    the socket's own DNS lookup, so a rebinding answer cannot slip in between
 *    the check and the connection;
 *  - no redirects, a short timeout and a small size limit;
 *  - the document must name itself (`client_id` equal to the URL) and be a
 *    public client (`token_endpoint_auth_method` "none"), with no secret.
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';
import { z } from 'zod';

/** What the authorization server needs to know about a CIMD client. */
export interface CimdClient {
  client_id: string;
  client_name?: string;
  client_uri?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none';
  grant_types?: string[];
  response_types?: string[];
  scope?: string;
}

export interface FetchedDocument {
  status: number;
  contentType: string | undefined;
  cacheControl: string | undefined;
  body: string;
}

export type DocumentFetcher = (url: URL) => Promise<FetchedDocument>;

/** The draft's suggested ceiling for a metadata document; real ones are a few hundred bytes. */
export const MAX_DOCUMENT_BYTES = 5 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_MS = 60 * 60_000;
const MIN_CACHE_MS = 60_000;
const MAX_CACHE_MS = 24 * 60 * 60_000;
const MAX_CACHED_CLIENTS = 100;
/** A refused document is not fetched again for this long, so a bad client_id cannot make every request a fetch. */
const FAILURE_CACHE_MS = 60_000;
/** When a refresh fails, a document that was good is still used for up to this long (the host may be briefly down). */
const STALE_GRACE_MS = 7 * 24 * 60 * 60_000;

/** True when `clientId` is meant as a metadata document URL rather than a registered id. */
export function isCimdClientId(clientId: string): boolean {
  return clientId.startsWith('https://');
}

/**
 * Checks the shape of a CIMD client_id URL. Throws with a reason when it is
 * not acceptable; returns the parsed URL otherwise.
 */
export function parseCimdUrl(clientId: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new Error('client_id is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new Error('client_id must be an https URL');
  if (url.username || url.password) throw new Error('client_id must not contain credentials');
  if (url.hash) throw new Error('client_id must not contain a fragment');
  if (url.port !== '') throw new Error('client_id must use the default https port');
  if (url.pathname === '/' || url.pathname === '') throw new Error('client_id must have a path');
  if (/(^|\/)\.\.?(\/|$)/.test(url.pathname)) throw new Error('client_id must not contain dot segments');
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) throw new Error('client_id must use a host name, not an IP address');
  // The URL is the identity; anything that normalises differently is refused rather than guessed at.
  if (url.href !== clientId) throw new Error('client_id must be in normalised form');
  return url;
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  // ::ffff:0:0/96 (IPv4-mapped) is deliberately absent: BlockList would match every IPv4 address against it.
  // Mapped addresses are unwrapped and judged as IPv4 in isNonPublicAddress instead.
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23],
  ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(net, prefix, 'ipv6');

/** True for an address a server-side fetch must never reach: private, loopback, link-local, reserved, mapped or translated. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // An IPv4-mapped address (::ffff:a.b.c.d, in any spelling) is judged by the IPv4 address it carries.
    const normalised = new URL(`http://[${address}]/`).hostname; // e.g. [::ffff:7f00:1]
    const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(normalised);
    if (mapped) {
      const hi = Number.parseInt(mapped[1]!, 16);
      const lo = Number.parseInt(mapped[2]!, 16);
      return isNonPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/** A DNS lookup for the socket that fails unless every resolved address is public. */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    const list = addresses as LookupAddress[];
    const bad = list.find(a => isNonPublicAddress(a.address));
    if (list.length === 0 || bad) {
      const refusal = Object.assign(new Error(`${hostname} resolves to a non-public address`), { code: 'ENOTPUBLIC' });
      return callback(refusal, '', 0);
    }
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    return callback(null, list[0]!.address, list[0]!.family);
  });
};

/** The production fetcher: one GET over https with the guards above. */
export const fetchDocument: DocumentFetcher = url =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'GET', headers: { Accept: 'application/json' }, lookup: publicOnlyLookup, timeout: FETCH_TIMEOUT_MS },
      res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_DOCUMENT_BYTES) {
            req.destroy(new Error(`metadata document is larger than ${MAX_DOCUMENT_BYTES} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers['content-type'],
            cacheControl: res.headers['cache-control'],
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    // `timeout` above is an idle timeout; this one bounds the whole exchange, so a host that
    // trickles one byte at a time cannot hold the connection.
    const deadline = setTimeout(() => req.destroy(new Error('metadata document fetch took too long')), FETCH_TIMEOUT_MS);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new Error('metadata document fetch timed out')));
    req.on('error', reject);
    req.end();
  });

const redirectUri = z.string().refine(value => {
  try {
    const u = new URL(value);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    // Native clients (Claude Code, Codex) listen on a loopback port.
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}, 'redirect_uris must be https URLs or http loopback URLs, without a fragment');

const DocumentSchema = z.looseObject({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  client_uri: z.string().max(2000).optional(),
  redirect_uris: z.array(redirectUri).min(1).max(20),
  token_endpoint_auth_method: z.string().optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().optional(),
});

/** Validates a fetched document against its URL. Throws with a reason when it cannot be used. */
export function validateDocument(clientId: string, fetched: FetchedDocument): CimdClient {
  if (fetched.status !== 200) throw new Error(`metadata document answered HTTP ${fetched.status}`);
  if (!/^application\/([a-z0-9.+-]*\+)?json\b/i.test(fetched.contentType ?? '')) throw new Error('metadata document is not JSON');
  let raw: unknown;
  try {
    raw = JSON.parse(fetched.body);
  } catch {
    throw new Error('metadata document is not valid JSON');
  }
  const parsed = DocumentSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`metadata document is invalid: ${parsed.error.issues.map(i => i.message).join('; ')}`);
  const doc = parsed.data;
  if (doc.client_id !== clientId) throw new Error('metadata document client_id does not match its URL');
  if ('client_secret' in doc || 'client_secret_expires_at' in doc) throw new Error('metadata document must not contain a client secret');
  const method = doc.token_endpoint_auth_method ?? 'none';
  // A client may prefer another method (ChatGPT lists private_key_jwt) yet say it also supports "none".
  // This server only offers "none" and "client_secret_post" in its metadata, so such a client negotiates
  // "none": it is treated as a public client, protected by PKCE, and no client assertion is ever trusted.
  const canBePublic = method === 'none' || (doc.token_endpoint_auth_methods_supported?.includes('none') ?? false);
  if (!canBePublic) throw new Error(`token_endpoint_auth_method "${method}" is not supported; only public clients ("none") can use a metadata document here`);
  if (doc.grant_types && !doc.grant_types.includes('authorization_code')) throw new Error('metadata document does not allow the authorization_code grant');
  if (doc.response_types && !doc.response_types.includes('code')) throw new Error('metadata document does not allow the code response type');
  return {
    client_id: doc.client_id,
    client_name: doc.client_name,
    client_uri: doc.client_uri,
    redirect_uris: doc.redirect_uris,
    token_endpoint_auth_method: 'none',
    grant_types: doc.grant_types,
    response_types: doc.response_types,
    scope: doc.scope,
  };
}

/** How long a document may be cached, from its Cache-Control header, clamped to a sane window. */
export function cacheLifetimeMs(cacheControl: string | undefined): number {
  if (cacheControl && /\b(no-store|no-cache)\b/i.test(cacheControl)) return MIN_CACHE_MS;
  const maxAge = cacheControl ? /\bmax-age=(\d+)/i.exec(cacheControl) : null;
  if (!maxAge) return DEFAULT_CACHE_MS;
  return Math.min(MAX_CACHE_MS, Math.max(MIN_CACHE_MS, Number(maxAge[1]) * 1000));
}

/** Resolves CIMD client ids to clients, with a small in-memory cache. */
export class CimdResolver {
  private readonly cache = new Map<string, { until: number; fetchedAt: number; client: CimdClient }>();
  private readonly failures = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<CimdClient | undefined>>();
  /** Clients currently served from a stale entry because their host is unreachable. */
  private readonly stale = new Set<string>();

  constructor(private readonly fetcher: DocumentFetcher = fetchDocument) {}

  /** The client the document describes, or undefined when it cannot be used (the reason is logged). */
  async resolve(clientId: string): Promise<CimdClient | undefined> {
    const now = Date.now();
    const hit = this.cache.get(clientId);
    if (hit && hit.until > now) return hit.client;
    const failedUntil = this.failures.get(clientId);
    if (failedUntil !== undefined && failedUntil > now) return hit && this.stale.has(clientId) ? hit.client : undefined;
    // Concurrent requests for the same client share one fetch.
    const pending = this.inFlight.get(clientId);
    if (pending) return pending;
    const job = this.refresh(clientId, hit).finally(() => this.inFlight.delete(clientId));
    this.inFlight.set(clientId, job);
    return job;
  }

  private async refresh(clientId: string, previous: { fetchedAt: number; client: CimdClient } | undefined): Promise<CimdClient | undefined> {
    // Only an unreachable host (network error, 5xx) may fall back to the last good document; a document
    // that now answers but no longer validates (a redirect URI removed, say) is refused at once.
    let transient = false;
    try {
      const url = parseCimdUrl(clientId);
      const fetched = await this.fetcher(url).catch(error => {
        transient = true;
        throw error;
      });
      if (fetched.status >= 500) transient = true;
      const client = validateDocument(clientId, fetched);
      this.failures.delete(clientId);
      this.stale.delete(clientId);
      if (!this.cache.has(clientId) && this.cache.size >= MAX_CACHED_CLIENTS) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(clientId, { until: Date.now() + cacheLifetimeMs(fetched.cacheControl), fetchedAt: Date.now(), client });
      return client;
    } catch (error) {
      console.error(`[auth] client metadata document ${JSON.stringify(clientId.slice(0, 200))} refused: ${error instanceof Error ? error.message : String(error)}`);
      if (this.failures.size >= MAX_CACHED_CLIENTS) this.failures.delete(this.failures.keys().next().value!);
      this.failures.set(clientId, Date.now() + FAILURE_CACHE_MS);
      // A client that was fine a moment ago keeps working through a short outage of its host,
      // instead of being told invalid_client (which some clients treat as "forget your credentials").
      if (transient && previous && Date.now() - previous.fetchedAt < STALE_GRACE_MS) {
        this.stale.add(clientId);
        return previous.client;
      }
      this.stale.delete(clientId);
      this.cache.delete(clientId);
      return undefined;
    }
  }
}
