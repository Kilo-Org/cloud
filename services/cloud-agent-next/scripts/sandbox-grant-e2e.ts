/**
 * Local end-to-end run of the C5 sandbox grant: the Session DO's writer, broker mint and end
 * (`src/uts-sandbox-grant.ts`) against the development UTS mint Worker
 * (`services/uts`: `wrangler dev -c wrangler.dev.jsonc --var UTS_SANDBOX_GRANT_ROUTES:on`, which
 * answers on the development issuer) and the local identity store (`dev/local/auth/identity-db.sh`).
 * STS is a stand-in binding that hands out the development stand-in tokens the mint Worker accepts
 * (`uts-dev-sts:<workload>:<scope>`). Synthetic accounts and organizations only; it prints ids and
 * outcomes, never a token.
 *
 *   UTS_E2E_PSQL  command that runs psql as the database owner, such as
 *                 `docker exec -i kilo-dev-identity-postgres psql -U postgres -d uts`
 */
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import type { BundleResult, MintRequest, MintResult } from '@kilocode/sts-contracts';
import {
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import { z } from 'zod';
import { requestUtsLocalCredential } from '../src/uts-local-credentials.js';
import {
  admitSandboxGrant,
  mintSandboxGrantToken,
  retireSandboxGrants,
  sandboxGrantScope,
  UTS_SANDBOX_GRANT_KEY,
} from '../src/uts-sandbox-grant.js';

const psql = z.string().min(1).parse(process.env.UTS_E2E_PSQL).split(' ');
const sql = (text: string) =>
  execFileSync(psql[0], [...psql.slice(1), '-At', '-v', 'ON_ERROR_STOP=1', '-c', text], {
    encoding: 'utf8',
  }).trim();

let failed = 0;
function check(step: string, ok: boolean, detail: unknown = '') {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${step.padEnd(64)} ${JSON.stringify(detail)}`);
}

function stsFor(workload: string) {
  return {
    // The grant routes read no secret bundle.
    async getBundle(): Promise<BundleResult> {
      return { status: 'unavailable', reason: 'internal', retryAfterSeconds: 1 };
    },
    async mintTokens(request: MintRequest): Promise<MintResult> {
      return {
        status: 'ok',
        tokens: request.tokens.map(entry => ({
          status: 'issued' as const,
          audience: entry.audience,
          scope: entry.scope,
          token: `uts-dev-sts:${workload}:${entry.scope}`,
          jti: randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
}
const envFor = (workload: string) =>
  ({ ENVIRONMENT: 'development', SANDBOX_GRANT_ISSUER: 'uts', STS: stsFor(workload) }) as const;
const env = envFor('cloud-agent-next');

function memory() {
  const map = new Map<string, unknown>();
  return {
    map,
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void map.set(key, structuredClone(value)),
  };
}

const run = randomUUID().slice(0, 8);
const owner = `e2e-c5-owner-${run}`;
const blocked = `e2e-c5-blocked-${run}`;
const tenant = randomUUID();
const foreignTenant = randomUUID();
sql(`INSERT INTO uts.accounts (id, primary_email) VALUES
  ('${owner}', '${owner}@example.test'), ('${blocked}', '${blocked}@example.test');
UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = '${blocked}';
INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
  VALUES ('${tenant}', '${owner}', 'member', 1);`);

function authorization(patch: Partial<RuntimeAuthorization> = {}): RuntimeAuthorization {
  const now = Date.now();
  return RuntimeAuthorizationSchema.parse({
    version: 1,
    id: randomUUID(),
    resourceKind: 'cloud-agent-next',
    resourceId: `session-${run}`,
    userId: owner,
    authorizationUserId: owner,
    organizationId: tenant,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 2 * 3_600_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
    ...patch,
  });
}

const GrantStateSchema = z.object({
  current: z.object({ grantId: z.uuid(), sessionKey: z.string() }).nullable(),
});
const grantOf = (storage: ReturnType<typeof memory>) =>
  GrantStateSchema.parse(storage.map.get(UTS_SANDBOX_GRANT_KEY)).current;
const row = (grantId: string) =>
  sql(
    `SELECT concat_ws('|', account_id, org_id, authorization_id, allocation_id, status,
       array_to_string(allowed_scopes, ','), round(extract(epoch FROM expires_at))::bigint)
     FROM uts.sandbox_grants WHERE id = '${grantId}'`
  ).split('|');

const sessionId = `session-${run}`;
const scope = sandboxGrantScope(env, 'kilo-gateway');
check(
  'selected gateway destination maps to its sandbox scope',
  scope === 'kilo-gateway:inference',
  scope
);
check(
  'kilo-api and session-ingest keep their path',
  sandboxGrantScope(env, 'kilo-api') === null && sandboxGrantScope(env, 'session-ingest') === null
);
check('unselected issuer selects nothing', sandboxGrantScope({}, 'kilo-gateway') === null);
const gatewayScope = 'kilo-gateway:inference';

// Launch -> allocation admission -> grant.
const storage = memory();
const auth = authorization();
check(
  'admit at allocation admission',
  await admitSandboxGrant({ env, storage, sessionId, authorization: auth, allocationId: 'alloc-1' })
);
const first = grantOf(storage);
const firstRow = first ? row(first.grantId) : [];
const deadline = Math.round(Date.parse(auth.delegationExpiresAt) / 1000);
check(
  'grant row binds owner, tenant, authorization, allocation, scope',
  first !== null &&
    firstRow.slice(0, 6).join('|') ===
      [owner, tenant, auth.id, 'alloc-1', 'active', gatewayScope].join('|'),
  { grant: first?.grantId, sessionKey: first?.sessionKey, status: firstRow[4] }
);
check('grant expires at the original deadline', Math.abs(Number(firstRow[6]) - deadline) <= 5, {
  expires: Number(firstRow[6]) - deadline,
});
check(
  'replay keeps the same grant',
  (await admitSandboxGrant({
    env,
    storage,
    sessionId,
    authorization: auth,
    allocationId: 'alloc-1',
  })) && grantOf(storage)?.grantId === first?.grantId
);
check(
  'replay wrote no second row',
  sql(`SELECT count(*) FROM uts.sandbox_grants WHERE sandbox_session_id LIKE '${sessionId}:%'`) ===
    '1'
);

// Mint and use.
const minted = await mintSandboxGrantToken({
  env,
  storage,
  scope: gatewayScope,
  authorization: auth,
  allocationId: 'alloc-1',
});
const claims = minted ? decodeJwt(minted) : null;
check(
  'mint the exact destination token',
  claims !== null &&
    claims.sub === owner &&
    claims.sid === first?.grantId &&
    claims.org === tenant &&
    claims.aud === 'kilo-gateway' &&
    claims.scope === gatewayScope &&
    JSON.stringify(claims.act) === '{"sub":"cloud-agent-next"}' &&
    (claims.exp ?? 0) - (claims.iat ?? 0) <= 300 &&
    claims.sandbox_grant === true,
  claims && {
    aud: claims.aud,
    scope: claims.scope,
    act: claims.act,
    lifetime: (claims.exp ?? 0) - (claims.iat ?? 0),
  }
);
check(
  'the minted token is not a session bearer',
  claims?.sid !== sessionId && claims?.client_id === 'cloud-agent-next'
);

// Refusals.
const mintWith = (patch: Partial<Parameters<typeof mintSandboxGrantToken>[0]>) =>
  mintSandboxGrantToken({
    env,
    storage,
    scope: gatewayScope,
    authorization: auth,
    allocationId: 'alloc-1',
    ...patch,
  });
check('wrong allocation denied', (await mintWith({ allocationId: 'alloc-other' })) === null);
check('wrong authorization denied', (await mintWith({ authorization: authorization() })) === null);
check(
  'revoked authorization denied',
  (await mintWith({ authorization: { ...auth, state: 'revoked' } })) === null
);
check(
  'expired authorization denied',
  (await mintWith({ now: Date.parse(auth.delegationExpiresAt) + 1 })) === null
);
check('wrong caller workload cannot mint', (await mintWith({ env: envFor('web') })) === null);
check(
  'wrong caller workload cannot issue',
  !(await admitSandboxGrant({
    env: envFor('web'),
    storage: memory(),
    sessionId: `${sessionId}-web`,
    authorization: auth,
    allocationId: 'alloc-1',
  }))
);
const scopeEscalation = await requestUtsLocalCredential(
  env,
  '/internal/sandbox-tokens',
  'uts:sandbox-token.mint',
  { grant_id: first?.grantId, scope: 'kilo-api:profile.read' }
);
check(
  'scope outside the grant denied at UTS',
  scopeEscalation.status === 'denied',
  scopeEscalation.status
);
check(
  'blocked owner gets no grant',
  !(await admitSandboxGrant({
    env,
    storage: memory(),
    sessionId: `${sessionId}-blocked`,
    authorization: authorization({ userId: blocked, authorizationUserId: blocked }),
    allocationId: 'alloc-1',
  }))
);
check(
  'foreign tenant gets no grant',
  !(await admitSandboxGrant({
    env,
    storage: memory(),
    sessionId: `${sessionId}-tenant`,
    authorization: authorization({ organizationId: foreignTenant }),
    allocationId: 'alloc-1',
  }))
);
check(
  'delegated actor gets no grant',
  !(await admitSandboxGrant({
    env,
    storage: memory(),
    sessionId: `${sessionId}-actor`,
    authorization: authorization({ authorizationUserId: `${owner}-other` }),
    allocationId: 'alloc-1',
  }))
);

// Supersede: a new allocation gets a new grant and the old one ends.
check(
  'new allocation admits a new grant',
  await admitSandboxGrant({ env, storage, sessionId, authorization: auth, allocationId: 'alloc-2' })
);
// The Session DO ends the superseded grant right after admission and retries pending ends from its
// alarm; this loop plays that alarm, at each answered retry time.
async function retireLikeSessionDo(all: boolean) {
  let attempts = 1;
  let retryAt = await retireSandboxGrants({ env, storage, all });
  while (retryAt !== null && attempts < 5) {
    await sleep(2_000);
    attempts += 1;
    retryAt = await retireSandboxGrants({ env, storage, all: false, now: retryAt });
  }
  return { attempts, retryAt };
}
const supersede = await retireLikeSessionDo(false);
check('superseded end confirmed', supersede.retryAt === null, supersede);
const second = grantOf(storage);
check(
  'superseded grant ended at UTS',
  first !== null &&
    second !== null &&
    second.grantId !== first.grantId &&
    row(first.grantId)[4] === 'ended',
  { second: second?.grantId }
);
const stale = await requestUtsLocalCredential(
  env,
  '/internal/sandbox-tokens',
  'uts:sandbox-token.mint',
  { grant_id: first?.grantId, scope: gatewayScope }
);
check('stale generation cannot mint', stale.status === 'denied', stale.status);
check('old allocation denied locally', (await mintWith({ allocationId: 'alloc-1' })) === null);
check('new allocation mints', (await mintWith({ allocationId: 'alloc-2' })) !== null);

// Expired grant at UTS.
const expiring = memory();
const expiringAuth = authorization();
await admitSandboxGrant({
  env,
  storage: expiring,
  sessionId: `${sessionId}-exp`,
  authorization: expiringAuth,
  allocationId: 'alloc-1',
});
const expiringGrant = grantOf(expiring);
sql(
  `UPDATE uts.sandbox_grants SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' WHERE id = '${expiringGrant?.grantId}'`
);
const expired = await requestUtsLocalCredential(
  env,
  '/internal/sandbox-tokens',
  'uts:sandbox-token.mint',
  { grant_id: expiringGrant?.grantId, scope: gatewayScope }
);
check('expired grant denied at UTS', expired.status === 'denied', expired.status);

// End.
const { retryAt: retry, attempts } = await retireLikeSessionDo(true);
console.log(`end attempts ${attempts}`);
check('end confirmed', retry === null && second !== null && row(second.grantId)[4] === 'ended', {
  retry,
});
check(
  'ended grant feed entry recorded',
  second !== null &&
    sql(
      `SELECT count(*) FROM uts.revocations WHERE kind = 'sandbox_grant' AND subject_id = '${second.grantId}'`
    ) === '1'
);
check('ended grant denied locally', (await mintWith({ allocationId: 'alloc-2' })) === null);
const afterEnd = await requestUtsLocalCredential(
  env,
  '/internal/sandbox-tokens',
  'uts:sandbox-token.mint',
  { grant_id: second?.grantId, scope: gatewayScope }
);
check('ended grant denied at UTS', afterEnd.status === 'denied', afterEnd.status);
check('second end is a no-op', (await retireSandboxGrants({ env, storage, all: true })) === null);

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
