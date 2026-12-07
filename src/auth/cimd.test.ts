import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CimdResolver, cacheLifetimeMs, isNonPublicAddress, parseCimdUrl, validateDocument, type FetchedDocument } from './cimd.js';

const ID = 'https://client.example.com/oauth/metadata.json';
const doc = (body: unknown, extra: Partial<FetchedDocument> = {}): FetchedDocument => ({
  status: 200,
  contentType: 'application/json; charset=utf-8',
  cacheControl: undefined,
  body: JSON.stringify(body),
  ...extra,
});
const good = { client_id: ID, client_name: 'Example', redirect_uris: ['https://client.example.com/callback', 'http://127.0.0.1/cb'], token_endpoint_auth_method: 'none' };

test('accepts only normalised https client_id URLs with a path and a host name', () => {
  assert.equal(parseCimdUrl(ID).host, 'client.example.com');
  for (const bad of [
    'http://client.example.com/m.json',
    'https://client.example.com',
    'https://client.example.com/',
    'https://user:pw@client.example.com/m.json',
    'https://client.example.com/m.json#x',
    'https://client.example.com:8443/m.json',
    'https://127.0.0.1/m.json',
    'https://[::1]/m.json',
    'https://client.example.com/a/../m.json',
    'https://CLIENT.example.com/m.json',
  ]) {
    assert.throws(() => parseCimdUrl(bad), Error, bad);
  }
});

test('treats private, loopback, link-local, reserved and mapped addresses as non-public', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::FFFF:A9FE:A9FE', '64:ff9b::7f00:1', 'not-an-ip']) {
    assert.equal(isNonPublicAddress(address), true, address);
  }
  for (const address of ['1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isNonPublicAddress(address), false, address);
  }
});

test('a valid document becomes a public client', () => {
  const client = validateDocument(ID, doc(good));
  assert.equal(client.client_id, ID);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.deepEqual(client.redirect_uris, good.redirect_uris);
});

test('refuses documents that do not name themselves, carry secrets, or are not public clients', () => {
  const cases: Array<[string, FetchedDocument]> = [
    ['other client_id', doc({ ...good, client_id: 'https://evil.example.com/m.json' })],
    ['secret', doc({ ...good, client_secret: 's' })],
    ['confidential', doc({ ...good, token_endpoint_auth_method: 'client_secret_basic' })],
    ['no redirect', doc({ ...good, redirect_uris: [] })],
    ['bad redirect scheme', doc({ ...good, redirect_uris: ['javascript:alert(1)'] })],
    ['http non-loopback redirect', doc({ ...good, redirect_uris: ['http://client.example.com/cb'] })],
    ['no code grant', doc({ ...good, grant_types: ['client_credentials'] })],
    ['not 200', doc(good, { status: 404 })],
    ['not json type', doc(good, { contentType: 'text/html' })],
    ['broken json', { ...doc(good), body: '{' }],
  ];
  for (const [label, fetched] of cases) assert.throws(() => validateDocument(ID, fetched), Error, label);
});

test('a client that prefers private_key_jwt but also supports "none" (ChatGPT) is accepted as a public client', () => {
  const chatgpt = { ...good, token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'], jwks_uri: 'https://client.example.com/jwks.json' };
  const client = validateDocument(ID, doc(chatgpt));
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.throws(() => validateDocument(ID, doc({ ...chatgpt, token_endpoint_auth_methods_supported: ['private_key_jwt'] })), /not supported/);
});

test('cache lifetime follows max-age within a one-minute to one-day window', () => {
  assert.equal(cacheLifetimeMs(undefined), 3_600_000);
  assert.equal(cacheLifetimeMs('max-age=600'), 600_000);
  assert.equal(cacheLifetimeMs('max-age=5'), 60_000);
  assert.equal(cacheLifetimeMs('max-age=999999999'), 86_400_000);
  assert.equal(cacheLifetimeMs('no-store'), 60_000);
});

test('the resolver caches a good document and refuses a bad one without throwing', async () => {
  let fetches = 0;
  const resolver = new CimdResolver(async url => {
    fetches += 1;
    return url.href === ID ? doc(good, { cacheControl: 'max-age=300' }) : doc({ ...good, client_id: url.href, token_endpoint_auth_method: 'client_secret_post' });
  });
  assert.equal((await resolver.resolve(ID))?.client_name, 'Example');
  assert.equal((await resolver.resolve(ID))?.client_name, 'Example');
  assert.equal(fetches, 1);
  assert.equal(await resolver.resolve('https://other.example.com/m.json'), undefined);
  assert.equal(await resolver.resolve('https://127.0.0.1/m.json'), undefined);
  assert.equal(fetches, 2, 'an IP-literal client_id is refused before any fetch');
});

test('concurrent lookups share one fetch, and a refused client_id is not fetched again for a minute', async () => {
  let fetches = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  const resolver = new CimdResolver(async url => {
    fetches += 1;
    await gate;
    return url.href === ID ? doc(good) : doc({ ...good, client_id: url.href, client_secret: 'x' });
  });
  const both = Promise.all([resolver.resolve(ID), resolver.resolve(ID)]);
  release();
  const [a, b] = await both;
  assert.equal(a?.client_id, ID);
  assert.equal(b?.client_id, ID);
  assert.equal(fetches, 1);
  const bad = 'https://bad.example.com/m.json';
  assert.equal(await resolver.resolve(bad), undefined);
  assert.equal(await resolver.resolve(bad), undefined);
  assert.equal(fetches, 2, 'the refusal is cached');
});

test('an unreachable host keeps a known client working, a document that stopped validating does not', async () => {
  let mode: 'ok' | 'down' | 'invalid' = 'ok';
  const resolver = new CimdResolver(async () => {
    if (mode === 'down') throw new Error('ECONNREFUSED');
    if (mode === 'invalid') return doc({ ...good, token_endpoint_auth_method: 'client_secret_basic' });
    return doc(good, { cacheControl: 'max-age=0' });
  });
  const realNow = Date.now;
  try {
    assert.ok(await resolver.resolve(ID));
    Date.now = () => realNow() + 120_000; // past the one-minute minimum cache
    mode = 'down';
    assert.equal((await resolver.resolve(ID))?.client_id, ID, 'served from the last good copy');
    Date.now = () => realNow() + 240_000;
    mode = 'invalid';
    assert.equal(await resolver.resolve(ID), undefined, 'a document that no longer validates is refused');
  } finally {
    Date.now = realNow;
  }
});
