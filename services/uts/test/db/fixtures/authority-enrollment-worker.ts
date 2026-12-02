import { utsScopeEntry } from '@kilocode/uts-contracts';
import type { JWK } from 'jose';
import { type Env, readConfig } from '../../../src/env';
import { handleRequest } from '../../../src/http';
import { deployedStsCallers } from '../../../src/sts-callers';

type FixtureEnv = Env & { TEST_STS_JWK: JWK };

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, ctx, {
      ...deployedStsCallers(
        readConfig(env),
        ctx,
        () => async () => ({ body: { keys: [env.TEST_STS_JWK] }, age: null, oldestAge: null }),
        env.UTS_WEB_AUTHORITY_CALLERS === 'on'
      ),
      authorizationHandoff: null,
      signer: null,
      scopes: utsScopeEntry,
      recordingMailer: null,
      metadataFetcher: () =>
        Promise.reject(new Error('provider fetch is forbidden in this fixture')),
    });
  },
} satisfies ExportedHandler<FixtureEnv>;
