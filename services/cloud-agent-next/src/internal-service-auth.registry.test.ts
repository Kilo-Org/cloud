import {
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START,
  STS_SCOPE_REGISTRY,
} from '@kilocode/sts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { INTERNAL_ROUTES } from './internal-route-auth.js';
import {
  BALANCE_BYPASS,
  CLOUD_AGENT_NEXT_STS_AUDIENCE,
  INTERNAL_PROCEDURES,
  ORG_PENDING_INTERACTIONS_FORWARD,
  verifyServiceToken,
} from './internal-service-auth.js';
import {
  serviceToken,
  stubKeySet,
  testSigner,
  type TestSigner,
} from './internal-service-auth.test-fixture.js';

// One key for the file: the module-scope verifier caches the first key set it fetches.
let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const CONTRACTS = [
  ...Object.values(INTERNAL_PROCEDURES),
  BALANCE_BYPASS,
  ORG_PENDING_INTERACTIONS_FORWARD,
  ...Object.values(INTERNAL_ROUTES),
];

// The registry still lists the scopes of the retired Vercel BYOC routes. No
// route admits them; a later STS change removes them from the registry.
const RETIRED_REGISTRY_SCOPES = [
  STS_CLOUD_AGENT_NEXT_BYOC_ENROLLMENT_READ.scope,
  STS_CLOUD_AGENT_NEXT_BYOC_RUNTIME_IDENTITY_READ.scope,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_START.scope,
  STS_CLOUD_AGENT_NEXT_BYOC_SNAPSHOT_BUILD_CLEANUP.scope,
];

// No registry mock: this is the registry the Worker verifies against.
describe('the canonical STS registry', () => {
  it('registers exactly the receiver scopes for the cloud-agent-next audience', () => {
    expect([...(STS_SCOPE_REGISTRY[CLOUD_AGENT_NEXT_STS_AUDIENCE]?.scopes ?? [])].sort()).toEqual(
      [
        ...new Set([...CONTRACTS.map(contract => contract.scope), ...RETIRED_REGISTRY_SCOPES]),
      ].sort()
    );
  });

  it('admits a token of each contract scope for each admitted workload', async () => {
    stubKeySet(signer);
    for (const contract of CONTRACTS) {
      for (const workload of contract.workloads) {
        const verdict = await verifyServiceToken(
          { STS_ENVIRONMENT: 'production' },
          await serviceToken(signer, { scope: contract.scope, workload }),
          contract,
          undefined
        );
        expect(verdict).toEqual({ ok: true, workload });
      }
    }
  });

  it('still refuses another registered scope and a workload the contract does not admit', async () => {
    stubKeySet(signer);
    const prepareAtStreams = await verifyServiceToken(
      { STS_ENVIRONMENT: 'production' },
      await serviceToken(signer, { scope: INTERNAL_PROCEDURES.prepareSession.scope }),
      INTERNAL_ROUTES.streamsClose,
      undefined
    );
    expect(prepareAtStreams).toMatchObject({ ok: false, status: 403, reason: 'scope_mismatch' });
    const codeReviewAtStreams = await verifyServiceToken(
      { STS_ENVIRONMENT: 'production' },
      await serviceToken(signer, {
        scope: INTERNAL_ROUTES.streamsClose.scope,
        workload: 'kilo-code-review-worker',
      }),
      INTERNAL_ROUTES.streamsClose,
      undefined
    );
    expect(codeReviewAtStreams).toMatchObject({
      ok: false,
      status: 403,
      reason: 'workload_not_allowed',
    });
  });
});
