import { STS_CANARY_VERIFY_PATH } from '@kilocode/sts-contracts';
import { handleFetch, type Env as PublishEnv } from './publish-usage';
import { handleQueue } from './consume-usage';
import {
  STS_CANARY_METADATA_PATH,
  handleStsCanaryVerify,
  runStsCanary,
  stsCanaryResourceMetadata,
  type StsCanaryEnv,
} from './sts-canary';

type Env = PublishEnv & StsCanaryEnv;

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    // The canary's own metadata sits before the publish routes and their 404 guard, and only the
    // canary's own STS settings decide whether it exists.
    if (pathname === STS_CANARY_METADATA_PATH) {
      const metadata = stsCanaryResourceMetadata(env);
      if (metadata !== null) {
        if (request.method !== 'GET') {
          return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
        }
        return metadata;
      }
    }
    // The STS canary route sits before the publish routes and their 404 guard.
    if (pathname === STS_CANARY_VERIFY_PATH) {
      return handleStsCanaryVerify(request, env, ctx);
    }
    return handleFetch(request, env, ctx);
  },
  queue: handleQueue,
  scheduled: runStsCanary,
} satisfies ExportedHandler<Env>;
