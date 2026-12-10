import {
  awsStackProxyWorkerMessageSchema,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type { AwsEgressProof } from '../egress/aws-egress-identity.js';
import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type {
  AwsNetworkSecretDecision,
  AwsNetworkSecretRequest,
} from '../egress/aws-network-secret-admission.js';
import { logger } from '../logger.js';
import { redeemScmCapabilityHeaders } from '../scm-broker/managed-forwarding.js';
import type { ControlPlaneScmForwardAdmissionResult } from '../shared/control-plane-protocol.js';
import type { Env } from '../types.js';

type ProxyRequest = Extract<AwsStackProxyMessage, { type: 'audit' | 'scm' | 'secret' }>;
type ScmDecision = Extract<AwsStackProxyWorkerMessage, { type: 'scm_result' }>['result'];

/**
 * An exception-admitted download has no repository grant, so the proxy must not forward
 * caller credentials that `cleanEgressHeaders` preserves. The proxy deletes Authorization
 * and Private-Token for every forwarded request; these replacements clear the rest.
 */
const PUBLIC_SCM_DOWNLOAD_HEADERS: [string, string][] = [
  ['cookie', ''],
  ['job-token', ''],
  ['deploy-token', ''],
  ['x-gitlab-static-object-token', ''],
];

/** The grant's owner decides; the stack proxy DO only routes. Builds own their builder's grant. */
function owner(env: Env, grant: AwsStackProxyGrant) {
  const proof: AwsEgressProof = { instanceId: grant.instanceId, allocationId: grant.allocationId };
  if (grant.build) {
    const { environmentId, buildId } = grant.build;
    const build = env.ENVIRONMENT_BUILD.getByName(environmentId);
    return {
      audit: (row: unknown) => build.recordAwsBuildEgressAudit(environmentId, buildId, proof, row),
      admitScm: (request: AwsScmAdmission) =>
        build.admitAwsBuildScm(environmentId, buildId, proof, request),
      // EC2 builds refuse network secrets, so a builder has no placeholder to resolve.
      resolveSecret: async (
        _request: AwsNetworkSecretRequest
      ): Promise<AwsNetworkSecretDecision> => ({
        kind: 'unknown',
      }),
    };
  }
  const sandbox = env.SANDBOX_CONTROL.getByName(grant.sandboxId);
  return {
    audit: (row: unknown) => sandbox.recordAwsEgressAudit(proof, row),
    admitScm: (request: AwsScmAdmission) => sandbox.admitAwsScm(proof, request),
    resolveSecret: (request: AwsNetworkSecretRequest) =>
      sandbox.resolveAwsNetworkSecret(proof, request),
  };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function decideScm(
  env: Env,
  grant: AwsStackProxyGrant,
  message: Extract<ProxyRequest, { type: 'scm' }>
): Promise<ScmDecision> {
  const presented = new Map(message.headers);
  const admission: ControlPlaneScmForwardAdmissionResult = await owner(env, grant).admitScm({
    target: { url: message.url, method: message.method },
    authorization: {
      ...(presented.has('authorization')
        ? { authorization: presented.get('authorization') ?? '' }
        : {}),
      ...(presented.has('private-token')
        ? { privateToken: presented.get('private-token') ?? '' }
        : {}),
    },
  });
  if (!admission.ok) return { kind: 'deny', status: admission.status };
  // An unmanaged request keeps the credentials the sandbox sent, unless only the public
  // download exception admitted it; then no grant backs the target and credentials are cleared.
  if (admission.authority.type === 'unmanaged')
    return {
      kind: 'forward',
      headers:
        admission.authority.exception === 'public-scm-download'
          ? PUBLIC_SCM_DOWNLOAD_HEADERS
          : message.headers,
    };
  const redeemed = await redeemScmCapabilityHeaders(
    {
      method: message.method,
      url: message.url,
      ...(message.body === undefined
        ? {}
        : {
            contentType: message.body.contentType,
            body: decodeBase64(message.body.base64),
          }),
    },
    env.GIT_TOKEN_SERVICE,
    { provider: admission.authority.provider, capability: admission.authority.capability },
    admission.authority.outboundContainerId
  );
  if (!redeemed) return { kind: 'deny', status: 502 };
  return {
    kind: 'forward',
    headers: Object.entries(redeemed.headers).flatMap(([name, value]) =>
      value === undefined ? [] : [[name.toLowerCase(), value] as [string, string]]
    ),
  };
}

/**
 * Answers one audit or SCM request from the stack proxy. A request without a matching grant, or one
 * whose owner fails, gets a refusal; the link and the stack's other grants are unaffected.
 */
export async function answerStackProxyRequest(
  env: Env,
  grant: AwsStackProxyGrant | undefined,
  message: ProxyRequest
): Promise<AwsStackProxyWorkerMessage> {
  const fields = { sandboxId: message.sandboxId, allocationId: message.allocationId };
  if (message.type === 'audit') {
    let accepted = false;
    try {
      accepted = grant !== undefined && (await owner(env, grant).audit(message.request)).ok;
    } catch (error) {
      logger
        .withFields({ ...fields, errorName: error instanceof Error ? error.name : 'unknown' })
        .warn('AWS stack proxy audit failed');
    }
    return { type: 'audit_result', id: message.id, accepted };
  }
  if (message.type === 'secret') {
    let result: AwsNetworkSecretDecision = { kind: 'unknown' };
    try {
      if (grant)
        result = await owner(env, grant).resolveSecret({
          credential: message.credential,
          url: message.url,
          method: message.method,
        });
    } catch (error) {
      logger
        .withFields({ ...fields, errorName: error instanceof Error ? error.name : 'unknown' })
        .warn('AWS stack proxy secret decision failed');
      result = { kind: 'unavailable', retryable: true };
    }
    const reply = awsStackProxyWorkerMessageSchema.safeParse({
      type: 'secret_result',
      id: message.id,
      result,
    });
    return reply.success
      ? reply.data
      : {
          type: 'secret_result',
          id: message.id,
          result: { kind: 'unavailable', retryable: false },
        };
  }
  let result: ScmDecision = { kind: 'deny', status: 403 };
  try {
    if (grant) result = await decideScm(env, grant, message);
  } catch (error) {
    // Error messages can carry the target URL; log only the error class.
    logger
      .withFields({ ...fields, errorName: error instanceof Error ? error.name : 'unknown' })
      .warn('AWS stack proxy SCM decision failed');
    result = { kind: 'deny', status: 503 };
  }
  const reply = awsStackProxyWorkerMessageSchema.safeParse({
    type: 'scm_result',
    id: message.id,
    result,
  });
  return reply.success
    ? reply.data
    : { type: 'scm_result', id: message.id, result: { kind: 'deny', status: 502 } };
}
