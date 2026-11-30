import { withDORetry } from '@kilocode/worker-utils';
import {
  CREDENTIAL_ISSUANCE_METADATA_PATH,
  CREDENTIAL_ISSUANCE_PATH,
  handleCredentialIssuanceIngress,
} from './credential-issuance-ingress';
import { getSignerDOStub } from './dos/SignerDO';
import type { Env } from './env';
import { handleQueue } from './queue';
import { handleScheduled } from './scheduled';

export { RegistryDO } from './dos/RegistryDO';
export { SignerDO } from './dos/SignerDO';
export { StreamDO } from './dos/StreamDO';
export { VerifierDO } from './dos/VerifierDO';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (
      (request.method === 'POST' && url.pathname === CREDENTIAL_ISSUANCE_PATH) ||
      (request.method === 'GET' && url.pathname === CREDENTIAL_ISSUANCE_METADATA_PATH)
    ) {
      return handleCredentialIssuanceIngress(request, env, ctx);
    }
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      url.pathname === '/.well-known/audit-checkpoint-keys.json'
    ) {
      const keys = await withDORetry(
        () => getSignerDOStub(env),
        stub => stub.publicKeys(),
        'publicKeys'
      );
      return Response.json({ keys }, { headers: { 'cache-control': 'public, max-age=60' } });
    }
    return new Response('Not Found', { status: 404 });
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    await handleQueue(batch, env);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    await handleScheduled(controller, env);
  },
} satisfies ExportedHandler<Env>;
