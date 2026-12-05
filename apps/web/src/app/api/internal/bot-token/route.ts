/**
 * Internal API: mint a short-lived token for an internal bot user
 * (`bot-internal-<slug>`), such as the bouncer watch or the auto-routing
 * benchmark. Each workload runs as its own bot user, so it gets its own
 * per-user gateway limits instead of sharing a human's.
 *
 * The general mint uses `Authorization: Bearer <BOT_TOKEN_MINT_SECRET>`. Bouncer Watch and
 * Auto Routing Benchmark can instead use their own, separately scoped STS bearers. These
 * authenticate the caller only; the same eligibility checks and Web token signer run afterwards.
 *
 * Only internal bots are eligible: the `bot-internal-` id prefix, `is_bot`,
 * not blocked, a non-empty API-token pepper, and an owner or member role in
 * the requested organization. Humans and per-org product bots are refused.
 * The rules live in `@/lib/bot-users/eligibility`, shared with the catalog mint.
 *
 * Token shape:
 * - Family flag off: the legacy token with no audience, whatever the body asks.
 * - Family flag on, `audience` given: exactly that one audience.
 * - Family flag on, `audience` omitted: both `kilo-api` and `kilo-gateway`, for
 *   callers that still send one token to both. Strict multi-audience refusal
 *   retires this shape once those callers mint per audience.
 *
 * `INTERNAL_BOT_TOKEN_MINT_ISSUER=uts` retires the route: both arms answer 410
 * `{error:'use_uts_bot_token'}` and every caller mints at `POST /internal/bot-tokens` instead.
 * Unset keeps the two arms below, and is the rollback. A Vercel production deployment always
 * retires the route, whatever the switch says.
 *
 * URL: POST /api/internal/bot-token
 */

import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  INTERNAL_BOT_USER_ID_PREFIX,
} from '@kilocode/auto-routing-contracts';
import { timingSafeEqual } from '@kilocode/encryption';
import { BOUNCER_WATCH_BOT } from '@kilocode/uts-contracts';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  INTERNAL_CALLER_HEADER,
  callerLabel,
  observeInternalAuth,
} from '@kilocode/worker-utils/internal-auth-observation';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isResourceTokenIssuanceEnabled } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import { buildModernKiloTokenPayload } from '@kilocode/worker-utils/kilo-token-policy';
import jwt from 'jsonwebtoken';
import {
  isEligibleInternalBotAccount,
  isInternalBotOrganizationRole,
} from '@/lib/bot-users/eligibility';
import { authorizeInternalServiceRequest } from '@/lib/internal-api-auth';

const IdentitySchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().uuid(),
});
const AdditionalBenchmarkIdentities = z.array(
  IdentitySchema.extend({
    userId: z.string().startsWith(INTERNAL_BOT_USER_ID_PREFIX),
  }).strict()
);
const RequestSchema = IdentitySchema.extend({
  audience: z.enum([KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE]).optional(),
});

const ONE_HOUR_IN_SECONDS = 60 * 60;
const {
  workload: WATCH_CALLER,
  userId: WATCH_USER_ID,
  organizationId: WATCH_ORG_ID,
} = BOUNCER_WATCH_BOT;
const BENCHMARK_CALLER = 'auto-routing-benchmark';

function authorizeBenchmarkIdentity(userId: string, organizationId: string): NextResponse | null {
  const canonicalOrgId = organizationId.toLowerCase();
  if (userId === DEFAULT_BENCHMARK_USER_ID && canonicalOrgId === DEFAULT_BENCHMARK_ORG_ID) {
    return null;
  }
  // The Worker owns its run configuration; it cannot confer authority to mint for that identity.
  // Only Web deployment configuration can enroll additional exact pairs.
  const configured = process.env.BENCHMARK_BOT_MINT_ADDITIONAL_IDENTITIES;
  if (configured !== undefined && configured !== '') {
    try {
      const identities = AdditionalBenchmarkIdentities.parse(JSON.parse(configured));
      if (
        identities.some(
          pair => pair.userId === userId && pair.organizationId.toLowerCase() === canonicalOrgId
        )
      ) {
        return null;
      }
    } catch {
      return NextResponse.json({ error: 'Service unavailable' }, { status: 503 });
    }
  }
  return NextResponse.json({ error: 'Benchmark bot identity does not match' }, { status: 403 });
}

async function authorizeLegacyMint(req: NextRequest): Promise<NextResponse | null> {
  const secret = extractBearerToken(req.headers.get('authorization'));
  const mintSecret = await readServerSecret('BOT_TOKEN_MINT_SECRET').catch(() => '');
  if (!mintSecret || !secret || !timingSafeEqual(secret, mintSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  observeInternalAuth(
    'web',
    'bot_token_mint',
    'legacy_shared_secret',
    callerLabel(req.headers.get(INTERNAL_CALLER_HEADER))
  );
  return null;
}

/**
 * Whether the route has retired. A Vercel production deployment always retires it, whatever
 * `INTERNAL_BOT_TOKEN_MINT_ISSUER` says: Bouncer Watch and Auto Routing Benchmark mint at UTS in
 * production, and `BOT_TOKEN_MINT_SECRET` is no longer enrolled, so a stale, missing or invalid
 * value must not send a production request to the shared secret. Staging, previews and local
 * development keep the configured value, where unset is the rollback.
 */
function retiresMint(): boolean {
  return (
    process.env.VERCEL_ENV === 'production' || process.env.INTERNAL_BOT_TOKEN_MINT_ISSUER === 'uts'
  );
}

export async function POST(req: NextRequest) {
  // The UTS bot mint (`POST /internal/bot-tokens`) replaces this route. Once the flag is on,
  // every caller is refused before a credential, a database read or a signer is touched, so a
  // caller that has not moved fails loudly instead of silently keeping the shared secret.
  if (retiresMint()) {
    return NextResponse.json(
      { error: 'use_uts_bot_token', path: '/internal/bot-tokens' },
      { status: 410 }
    );
  }
  // The caller label selects the verifier, not the authority. An STS request never reads or
  // falls back to the shared key.
  const caller = req.headers.get(INTERNAL_CALLER_HEADER);
  const watch = caller === WATCH_CALLER;
  const benchmark = caller === BENCHMARK_CALLER;
  const auth =
    watch || benchmark
      ? await authorizeInternalServiceRequest(
          req,
          watch ? 'bouncer_watch_bot_mint' : 'benchmark_bot_mint',
          watch ? 'bot_token_mint_watch' : 'bot_token_mint_benchmark',
          async () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        )
      : await authorizeLegacyMint(req);
  if (auth instanceof Response) return auth;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', issues: parsed.error.issues },
      { status: 400 }
    );
  }
  const { userId, organizationId, audience } = parsed.data;
  if (
    watch &&
    (userId !== WATCH_USER_ID || organizationId !== WATCH_ORG_ID || audience !== undefined)
  ) {
    return NextResponse.json({ error: 'Watch bot identity does not match' }, { status: 403 });
  }
  if (benchmark) {
    const refusal = authorizeBenchmarkIdentity(userId, organizationId);
    if (refusal) return refusal;
  }

  const [user] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .limit(1);
  if (!user) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }
  if (!isEligibleInternalBotAccount(user)) {
    return NextResponse.json({ error: 'User is not an internal bot' }, { status: 403 });
  }

  const [membership] = await db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.kilo_user_id, userId),
        eq(organization_memberships.organization_id, organizationId)
      )
    )
    .limit(1);
  if (!membership) {
    return NextResponse.json({ error: 'Organization membership not found' }, { status: 404 });
  }
  const organizationRole = membership.role;
  if (!isInternalBotOrganizationRole(organizationRole)) {
    return NextResponse.json(
      { error: 'Organization role is not supported for bot tokens' },
      { status: 403 }
    );
  }

  const extraPayload = { tokenSource: 'internal-bot', organizationId, organizationRole };

  if (!isResourceTokenIssuanceEnabled('internal-bot')) {
    const legacyToken = await generateApiToken(user, extraPayload, {
      expiresIn: ONE_HOUR_IN_SECONDS,
    });
    return NextResponse.json({
      token: legacyToken,
      expiresAt: new Date(Date.now() + ONE_HOUR_IN_SECONDS * 1000).toISOString(),
    });
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + ONE_HOUR_IN_SECONDS;
  const signedToken = jwt.sign(
    buildModernKiloTokenPayload({
      userId: user.id,
      pepper: user.api_token_pepper,
      env: process.env.NODE_ENV,
      audience: audience ?? [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
      issuedAt,
      expiresAt,
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      extra: extraPayload,
    }),
    await readNextAuthSecret(),
    { algorithm: 'HS256' }
  );
  return NextResponse.json({
    token: signedToken,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  });
}
