import test from 'node:test';
import assert from 'node:assert/strict';
import { GET, PUT } from '../app/api/workspace/route.ts';
import { sessionToken } from '../lib/auth.mjs';
import { initialState } from '../lib/invoice.mjs';
import { workspaceKey } from '../lib/store.mjs';

const origin = 'https://invoice.example';
const url = origin + '/api/workspace';
const endpoint = 'https://example.invalid';
const saved = { version: 7, state: initialState() };
const success = () => Response.json({ result: JSON.stringify(saved) });

function setup(t, reply, env = {}) {
  const original = process.env;
  process.env = {
    APP_PASSWORD: 'local-storage-test-password',
    UPSTASH_REDIS_REST_URL: endpoint,
    UPSTASH_REDIS_REST_TOKEN: 'fake-token',
    ...env,
  };
  t.after(() => { process.env = original; });
  const fetch = t.mock.method(globalThis, 'fetch', reply);
  const headers = { origin, cookie: 'invoice-session=' + sessionToken() };
  return {
    fetch,
    get: () => GET(new Request(url, { headers })),
    put: () => PUT(new Request(url, { method: 'PUT', headers, body: JSON.stringify(saved) })),
  };
}

test('an unauthenticated request cannot see storage diagnostics', async t => {
  const { fetch } = setup(t, success);
  assert.equal((await GET(new Request(url))).status, 401);
  assert.equal(fetch.mock.callCount(), 0);
});

test('accepts a pasted Vercel pair and reads the original key', async t => {
  const { get, fetch } = setup(t, success, {
    UPSTASH_REDIS_REST_URL: '  ', UPSTASH_REDIS_REST_TOKEN: '',
    KV_REST_API_URL: '  "' + endpoint + '"\n', KV_REST_API_TOKEN: " 'fake-token' ",
  });
  assert.deepEqual(await (await get()).json(), saved);
  const [target, options] = fetch.mock.calls[0].arguments;
  assert.equal(new URL(target).origin, endpoint);
  assert.equal(options.headers.Authorization, 'Bearer fake-token');
  assert.deepEqual(JSON.parse(options.body), ['GET', workspaceKey]);
  assert.equal(options.cache, 'no-store');
});

test('does not combine an Upstash URL with an unrelated Vercel token', async t => {
  const { get, fetch } = setup(t, success, { UPSTASH_REDIS_REST_TOKEN: '', KV_REST_API_TOKEN: 'unrelated' });
  const res = await get();
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /missing|incomplete/i);
  assert.equal(fetch.mock.callCount(), 0);
});

test('rejects a Redis protocol URL before making a request', async t => {
  const { get, fetch } = setup(t, success, { UPSTASH_REDIS_REST_URL: 'rediss://default:private@example.invalid:6379' });
  const res = await get();
  assert.equal(res.status, 503);
  const { error } = await res.json();
  assert.match(error, /https/i);
  assert.doesNotMatch(error, /private/);
  assert.equal(fetch.mock.callCount(), 0);
});

for (const [failure, first] of [
  ['a network failure', () => { throw new TypeError('offline'); }],
  ['HTTP 502', () => new Response('', { status: 502 })],
]) {
  test('retries a read once after ' + failure, async t => {
    let calls = 0;
    const { get } = setup(t, () => ++calls === 1 ? first() : success());
    assert.deepEqual(await (await get()).json(), saved);
    assert.equal(calls, 2);
  });
}

test('a persistent connection failure stops after two reads and hides details', async t => {
  const { get, fetch } = setup(t, () => { throw new Error('private-token'); });
  const res = await get();
  assert.equal(res.status, 503);
  assert.doesNotMatch((await res.json()).error, /private-token/);
  assert.equal(fetch.mock.callCount(), 2);
});

for (const [status, message, expected] of [
  [401, 'unauthorized', /token/i],
  [403, 'NOPERM', /access|permission/i],
  [404, 'not found', /address|URL/i],
  [400, 'ERR max requests limit exceeded', /limit/i],
  [429, 'slow down', /limit|too many/i],
  [200, 'ERR database is suspended', /suspended|inactive/i],
]) {
  test('explains ' + message + ' without leaking the response or switching databases', async t => {
    const { get, fetch } = setup(t, () => Response.json({ error: message + ' private-token' }, { status }),
      { KV_REST_API_URL: 'https://other.invalid', KV_REST_API_TOKEN: 'other-token' });
    const res = await get();
    assert.equal(res.status, 503);
    const { error } = await res.json();
    assert.match(error, expected);
    assert.doesNotMatch(error, /private-token|example\.invalid|fake-token/);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(new URL(fetch.mock.calls[0].arguments[0]).origin, endpoint);
  });
}

test('only an explicit missing Redis key can start a fresh book', async t => {
  let response;
  const { get } = setup(t, () => Response.json(response));
  for (response of [{}, { result: '' }, { result: 'broken' }, { result: 'null' },
    { result: '{"version":2,"state":{}}' }, { result: JSON.stringify({ state: saved.state }) }]) {
    const res = await get();
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /response|data|format|record/i);
  }
  response = { result: null };
  assert.deepEqual(await (await get()).json(), { state: null, version: 0 });
});

test('an interrupted save is never repeated automatically', async t => {
  const { put, fetch } = setup(t, () => { throw new Error('private-token'); });
  const res = await put();
  assert.equal(res.status, 503);
  assert.doesNotMatch((await res.json()).error, /private-token/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('saves still use version checks and require a valid acknowledgement', async t => {
  let result = 0;
  const { put } = setup(t, () => Response.json({ result }));
  assert.equal((await put()).status, 409);
  result = 'unexpected';
  assert.equal((await put()).status, 503);
  result = 1;
  assert.deepEqual(await (await put()).json(), { version: 8 });
});
const replacement = { NEW_KV_REST_API_URL: 'https://replacement.invalid', NEW_KV_REST_API_TOKEN: 'replacement-token' };

test('the named connection takes precedence for reads and writes', async t => {
  const { get, put, fetch } = setup(t, (_, options) =>
    JSON.parse(options.body)[0] === 'GET' ? success() : Response.json({result:1}), replacement);
  assert.deepEqual(await (await get()).json(), saved);
  assert.equal((await put()).status, 200);
  for (const call of fetch.mock.calls) {
    assert.equal(call.arguments[0], replacement.NEW_KV_REST_API_URL);
    assert.equal(call.arguments[1].headers.Authorization, 'Bearer replacement-token');
  }
});

test('an empty recovery database cannot initialize a book', async t => {
  const { get, put, fetch } = setup(t, (_, options) =>
    Response.json({result:JSON.parse(options.body)[0] === 'GET' ? null : -1}), replacement);
  assert.match((await (await get()).json()).error, /Restore/);
  assert.equal((await put()).status, 503);
  assert.equal(JSON.parse(fetch.mock.calls[1].arguments[1].body).at(-1), 'require-existing');
});

test('an incomplete replacement cannot fall back to an old database', async t => {
  const { get, fetch } = setup(t, success, {NEW_KV_REST_API_URL:replacement.NEW_KV_REST_API_URL});
  assert.equal((await get()).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});
