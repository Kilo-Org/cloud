import 'server-only';
import { memoizeLatest, readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { WorkOS } from '@workos-inc/node';

const workosFor = memoizeLatest((apiKey: string) => new WorkOS(apiKey));

/**
 * The WorkOS client for the current `WORKOS_API_KEY`. Call it per request, inside the code path
 * that talks to WorkOS; the client is rebuilt only when the key changes. An empty key throws here:
 * `new WorkOS('')` would fall back to `process.env.WORKOS_API_KEY`, which under `SECRETS_SOURCE=sts`
 * is an environment fallback, and with nothing set it refuses construction anyway.
 */
export async function getWorkOS(): Promise<WorkOS> {
  const apiKey = await readServerSecret('WORKOS_API_KEY');
  if (!apiKey) throw new Error('WORKOS_API_KEY is not configured');
  return workosFor(apiKey);
}
