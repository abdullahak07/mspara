import { authenticated, sameOrigin } from '../../../lib/auth.mjs';
import { redis, workspaceKey, saveScript, StorageError } from '../../../lib/store.mjs';
import { validateWorkspace } from '../../../lib/invoice.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const response = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request) {
  if (!authenticated(request)) return response({ error: 'Your session expired. Reload to sign in.' }, 401);
  let raw;
  try {
    raw = await redis(['GET', workspaceKey]);
  } catch (error) {
    return response({ error: error instanceof StorageError ? error.message : 'Could not load invoices. Please retry.' }, 503);
  }

  // The editor autosaves new books. Only a confirmed missing key can start one.
  if (raw === null) return response({ state: null, version: 0 });
  try {
    const book = typeof raw === 'string' ? JSON.parse(raw) : null;
    if (Number.isSafeInteger(book?.version) && book.version >= 0 && !validateWorkspace(book.state)) {
      return response(book);
    }
  } catch {
    // Do not return failed JSON or invoice fields to the browser.
  }
  return response({ error: 'Redis connected, but the saved invoice data could not be read. Check your backups before making changes.' }, 503);
}

export async function PUT(request: Request) {
  if (!authenticated(request)) return response({ error: 'Your session expired. Download a backup, then reload to sign in.' }, 401);
  if (!sameOrigin(request)) return response({ error: 'Invalid request origin.' }, 403);
  try {
    const text = await request.text();
    if (text.length > 4000000) return response({ error: 'Invoice history is too large. Export a backup.' }, 413);
    const { state, version } = JSON.parse(text);
    if (!Number.isSafeInteger(version) || version < 0) return response({ error: 'Invalid version.' }, 400);
    const error = validateWorkspace(state);
    if (error) return response({ error }, 400);
    const ok = await redis(['EVAL', saveScript, 1, workspaceKey, String(version), JSON.stringify({ state, version: version + 1 })]);
    if (ok === 0) return response({ error: 'Invoices changed in another tab. Download a backup of your edits, then reload.' }, 409);
    if (ok !== 1) throw new StorageError('Unexpected Redis response. The save could not be confirmed.');
    return response({ version: version + 1 });
  } catch (error) {
    const reason = error instanceof StorageError ? error.message : 'Could not save invoices.';
    return response({ error: reason + ' Keep this tab open and download a backup before reloading.' }, 503);
  }
}
