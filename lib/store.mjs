import { setTimeout as delay } from 'node:timers/promises';

// Only these messages may reach the client. Provider errors may contain private data.
export class StorageError extends Error {
  constructor(message, retryable = false) {
    super(message);
    this.retryable = retryable;
  }
}

function setting(value) {
  return (value || '').trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

function connection() {
  const env = process.env;
  const manualUrl = setting(env.UPSTASH_REDIS_REST_URL);
  const manualToken = setting(env.UPSTASH_REDIS_REST_TOKEN);
  const kvUrl = setting(env.KV_REST_API_URL);
  const kvToken = setting(env.KV_REST_API_TOKEN);
  // Never send a token to an address taken from a different connection.
  const recovery = env.NEW_KV_REST_API_URL !== undefined || env.NEW_KV_REST_API_TOKEN !== undefined;
  const [url, token] = recovery
    ? [setting(env.NEW_KV_REST_API_URL), setting(env.NEW_KV_REST_API_TOKEN)]
    : manualUrl && manualToken ? [manualUrl, manualToken] : [kvUrl, kvToken];
  if (!url || !token) {
    throw new StorageError('The Redis connection is missing or incomplete. In Vercel, connect your existing Upstash database to Production and redeploy.');
  }
  const endpoint = URL.canParse(url) ? new URL(url) : null;
  if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw new StorageError('Check the Redis address in Vercel. Use the HTTPS REST URL from your existing Upstash database, then redeploy.');
  }
  if (/[^\x21-\x7e]/.test(token)) {
    throw new StorageError('The Redis token has invalid characters. Copy the REST token from your existing Upstash database into Vercel and redeploy.');
  }
  return { url: endpoint.origin, token, recovery };
}

function providerError(status, detail) {
  if (/archived|suspended|inactive|disabled|deleted/i.test(detail)) {
    return new StorageError('Upstash reports an inactive database. Check the original database and its backups in Upstash before reconnecting.');
  }
  if (status === 401 || /wrongpass|invalid token|noauth/i.test(detail)) {
    return new StorageError('Upstash rejected the Redis token. Check that the REST URL and token in Vercel match the same database, then redeploy.');
  }
  if (status === 403 || /noperm|read.?only/i.test(detail)) {
    return new StorageError('Upstash denied access. Check the database permissions and the read/write REST token in Vercel.');
  }
  if (status === 429 || /limit exceeded|quota exceeded|too many requests/i.test(detail)) {
    return new StorageError('Upstash reported a usage limit. Check the database usage in Upstash before retrying.');
  }
  if (status === 404 || (status >= 300 && status < 400) || /database not found/i.test(detail)) {
    return new StorageError('The Redis address was not found. Check the original database in Upstash and its REST URL in Vercel.');
  }
  if (status >= 500 || status === 408) {
    return new StorageError('Upstash is temporarily unavailable. Wait a moment and retry.', true);
  }
  return new StorageError('Upstash rejected the request. Check the database status and access permissions in Upstash.');
}

async function send({url, token}, command) {
  let response, data;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(command), cache: 'no-store', redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    });
    data = await response.json();
  } catch (error) {
    if (!response || !(error instanceof SyntaxError)) {
      if (error?.cause?.code === 'ENOTFOUND') {
        throw new StorageError('The Redis address could not be found. Check the original database in Upstash and its REST URL in Vercel.');
      }
      throw new StorageError('Vercel could not reach Upstash. Retry, then check that the original database is active in Upstash.', true);
    }
  }
  if (!response.ok || data?.error != null) throw providerError(response.status, data?.error);
  if (!data || !Object.hasOwn(data, 'result')) throw new StorageError('Unexpected Redis response. Check the REST URL in Vercel.');
  return data.result;
}

export async function redis(command) {
  const config = connection();
  // Never initialize a new book during recovery, even from an older open tab.
  if (config.recovery && command[0] === 'EVAL') {
    command = [...command, 'require-existing'];
  }
  let result;
  try {
    result = await send(config, command);
  } catch (error) {
    // A timed-out write may already have committed. Only replay reads.
    if (command[0] !== 'GET' || !error.retryable) throw error;
    await delay(250);
    result = await send(config, command);
  }
  if (config.recovery && (result === null || result === -1)) {
    throw new StorageError('The new database is connected. Restore the invoice backup in Upstash, then click Retry.');
  }
  return result;
}

export const workspaceKey='paramount:workspace:v1';
export const saveScript=`local old=redis.call('GET',KEYS[1])
if not old and ARGV[3]=='require-existing' then return -1 end
local version=0
if old then version=cjson.decode(old).version end
if version~=tonumber(ARGV[1]) then return 0 end
redis.call('SET',KEYS[1],ARGV[2])
return 1`;
