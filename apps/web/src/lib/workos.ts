import 'server-only';
import { WorkOS } from '@workos-inc/node';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

/** The SDK's client-wide request budget: retries and the per-attempt timeout. */
export type WorkOsClientOptions = { timeout?: number; maxRetries?: number };

let cached: { key: string; options?: WorkOsClientOptions; client: WorkOS } | undefined;

export async function getWorkOsClient(options?: WorkOsClientOptions): Promise<WorkOS> {
  const key = await readServerSecret('WORKOS_API_KEY');
  if (
    cached?.key === key &&
    cached.options?.timeout === options?.timeout &&
    cached.options?.maxRetries === options?.maxRetries
  )
    return cached.client;
  // A caller with no budget keeps the SDK's one-argument construction.
  const client = options ? new WorkOS(key, options) : new WorkOS(key);
  cached = { key, options, client };
  return client;
}
