import { createRemoteJWKSet, jwtVerify } from 'jose';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import {
  AWS_STACK_PROXY_MIN_PROTOCOL_VERSION,
  AWS_STACK_PROXY_PROTOCOL_VERSION,
  awsStackProxyReleaseHealthRequestSchema,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { Context } from 'hono';
import { doCapabilityArgs } from '../do-capability.js';
import type { HonoContext } from '../hono-context.js';
import { readBoundedBody } from '../utils/read-bounded-body.js';

const issuer = 'https://token.actions.githubusercontent.com';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'));
const RELEASE_HEALTH_MAX_BODY_BYTES = 64 * 1024;

async function readReleaseHealthBody(request: Request): Promise<unknown> {
  const text = await readBoundedBody(request, RELEASE_HEALTH_MAX_BODY_BYTES);
  if (text === null || text.length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function logJwtVerificationFailed(error: unknown): void {
  const errorClass = error instanceof Error ? error.name : typeof error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  console.warn(
    JSON.stringify({
      event: 'aws_stack_proxy_release_health_jwt_verification_failed',
      errorClass,
      ...(typeof code === 'string' ? { errorCode: code } : {}),
    })
  );
}

export async function releaseHealth(c: Context<HonoContext>) {
  const token = c.req.header('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
  if (!token || c.env.ENVIRONMENT !== 'production') return c.notFound();
  const verified = await jwtVerify(token, keys, {
    issuer,
    audience: 'byoc-proxy-health',
    algorithms: ['RS256'],
    requiredClaims: ['exp'],
  }).catch(error => {
    logJwtVerificationFailed(error);
    return null;
  });
  const claims = verified?.payload;
  if (
    claims?.repository !== 'Kilo-Org/cloud' ||
    claims.ref !== 'refs/heads/main' ||
    claims.environment !== 'byoc-proxy-production' ||
    (claims.job_workflow_ref ?? claims.workflow_ref) !==
      'Kilo-Org/cloud/.github/workflows/byoc-proxy-release.yml@refs/heads/main'
  )
    return c.notFound();
  const parsed = awsStackProxyReleaseHealthRequestSchema.safeParse(
    await readReleaseHealthBody(c.req.raw)
  );
  if (!parsed.success) return new Response('Bad Request', { status: 400 });
  const { installation, account, region } = parsed.data;
  const capability = doCapabilityArgs(c.env, 'AwsStackProxy', 'releaseHealth', installation);
  const deadlineAt = Date.now() + 5000;
  const link = await withCallScope({ deadlineAt }, async () =>
    c.env.AWS_STACK_PROXY.getByName(installation, {
      retry: stubRetryForDeadline(deadlineAt),
    }).releaseHealth(account, region, ...capability)
  );
  c.header('Cache-Control', 'no-store');
  return c.json({
    min: AWS_STACK_PROXY_MIN_PROTOCOL_VERSION,
    max: AWS_STACK_PROXY_PROTOCOL_VERSION,
    link,
  });
}
