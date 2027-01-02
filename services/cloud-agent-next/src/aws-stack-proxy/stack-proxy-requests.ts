import { Buffer } from 'node:buffer';
import { validateGitCommitForSigning } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { withTimeout } from '@kilocode/worker-utils';
import { AWS_EGRESS_CONTROL_TIMEOUT_MS } from '@kilocode/worker-utils/aws-egress';
import {
  AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS,
  AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS,
  awsStackProxyWorkerMessageSchema,
  type AwsStackProxyGrant,
  type AwsStackProxyMessage,
  type AwsStackProxyWorkerMessage,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { GIT_TOKEN_RPC_SCM_REDEMPTION_METHODS } from '@kilocode/sts-contracts';
import type { AwsEgressProof } from '../egress/aws-egress-identity.js';
import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type {
  AwsNetworkSecretDecision,
  AwsNetworkSecretRequest,
} from '../egress/aws-network-secret-admission.js';
import {
  gitCommitSigningDenialStatus,
  shouldLogGitCommitSigningDenial,
} from '../git-commit-signing-denial.js';
import { logger } from '../logger.js';
import {
  resolveRuntimeHandleIssuer,
  runtimeHandleVerificationMethod,
  verifyRuntimeCredentialProxyHandle,
} from '../runtime-credential-proxy.js';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import { redeemScmCapabilityHeaders } from '../scm-broker/managed-forwarding.js';
import { gitTokenRpcAuth } from '../services/git-token-rpc-auth.js';
import type { ControlPlaneScmForwardAdmissionResult } from '../shared/control-plane-protocol.js';
import type { SessionGitCommitSigningAuthorization } from '../control-plane/session/session-do.js';
import { isControlSession } from '../session-identity.js';
import type { Env } from '../types.js';

type ProxyRequest = Extract<
  AwsStackProxyMessage,
  { type: 'audit' | 'scm' | 'secret' | 'git_sign' }
>;
type GitSignRequest = Extract<AwsStackProxyMessage, { type: 'git_sign' }>;
type GitSignReply = Extract<AwsStackProxyWorkerMessage, { type: 'git_sign_result' }>;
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

const METHOD_OVERRIDE_HEADER_NAMES = new Set<string>(AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS);
const METHOD_OVERRIDE_CLEARING_HEADERS: [string, string][] =
  AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS.map((name): [string, string] => [name, '']);

type ScmAdmissionAuthorization = NonNullable<AwsScmAdmission['authorization']>;

/** Exhaustive mapping from credential header names to the admission contract's fields. */
const SCM_CREDENTIAL_AUTHORIZATION_FIELDS: Record<
  (typeof AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS)[number],
  keyof ScmAdmissionAuthorization
> = {
  authorization: 'authorization',
  'private-token': 'privateToken',
};

/**
 * Clears HTTP method-override headers on every forward decision. Admission and capability
 * redemption see only the request's real method, so upstream hosts must not see an override.
 */
function withMethodOverrideClearing(
  headers: readonly (readonly [string, string])[]
): [string, string][] {
  return [
    ...headers
      .filter(([name]) => !METHOD_OVERRIDE_HEADER_NAMES.has(name.toLowerCase()))
      .map(([name, value]) => [name, value] as [string, string]),
    ...METHOD_OVERRIDE_CLEARING_HEADERS,
  ];
}

/**
 * Bounds one downstream RPC by the request's shared deadline. An expired deadline rejects before
 * starting the next hop; a late rejection from an abandoned operation is absorbed.
 */
function withDownstreamDeadline<T>(
  deadlineAt: number,
  errorMsg: string,
  operation: () => Promise<T>
): Promise<T> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return Promise.reject(new Error(errorMsg));
  const promise = operation();
  void promise.catch(() => {});
  return withTimeout(promise, remaining, errorMsg);
}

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

type Uint8ArrayWithFromBase64 = Uint8ArrayConstructor & {
  fromBase64?: (base64: string) => Uint8Array;
};

const BASE64_WHITESPACE_TEST = /[\t\n\f\r ]/;
const BASE64_WHITESPACE = /[\t\n\f\r ]+/g;

function decodeBase64(value: string): Uint8Array {
  const fromBase64 = (Uint8Array as Uint8ArrayWithFromBase64).fromBase64;
  if (typeof fromBase64 === 'function') return fromBase64(value);
  // Match atob and Uint8Array.fromBase64: ignore ASCII whitespace and allow unpadded input.
  const normalized = BASE64_WHITESPACE_TEST.test(value)
    ? value.replace(BASE64_WHITESPACE, '')
    : value;
  const len = normalized.length;
  if (len === 0) return new Uint8Array(0);
  if (
    len % 4 === 1 ||
    Buffer.byteLength(normalized, 'utf8') !== len ||
    normalized.includes('-') ||
    normalized.includes('_')
  ) {
    throw new Error('Invalid base64 payload');
  }
  const firstPad = normalized.indexOf('=');
  let padCount = 0;
  if (firstPad !== -1) {
    if (
      len % 4 !== 0 ||
      firstPad < len - 2 ||
      (firstPad === len - 2 && normalized.charCodeAt(len - 1) !== 61)
    ) {
      throw new Error('Invalid base64 payload');
    }
    padCount = len - firstPad;
  }
  const decoded = Buffer.from(normalized, 'base64');
  const expectedLen = Math.floor(((len - padCount) * 3) / 4);
  if (decoded.byteLength !== expectedLen) {
    throw new Error('Invalid base64 payload');
  }
  // Buffer.from can return a view into Node's shared pool; expose standalone bytes.
  return decoded.byteOffset === 0 && decoded.buffer.byteLength === decoded.byteLength
    ? new Uint8Array(decoded.buffer, 0, decoded.byteLength)
    : new Uint8Array(decoded);
}

async function decideScm(
  env: Env,
  grant: AwsStackProxyGrant,
  message: Extract<ProxyRequest, { type: 'scm' }>,
  deadlineAt: number,
  ctx?: SecretsExecutionContext
): Promise<ScmDecision> {
  const presented = new Map(message.headers);
  const authorization: ScmAdmissionAuthorization = {};
  for (const name of AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS) {
    if (presented.has(name)) {
      authorization[SCM_CREDENTIAL_AUTHORIZATION_FIELDS[name]] = presented.get(name) ?? '';
    }
  }
  const admission = await withDownstreamDeadline<ControlPlaneScmForwardAdmissionResult>(
    deadlineAt,
    'AWS stack proxy SCM admission timed out',
    () =>
      owner(env, grant).admitScm({
        target: { url: message.url, method: message.method },
        authorization,
      })
  );
  if (!admission.ok) return { kind: 'deny', status: admission.status };
  const { authority } = admission;
  // An unmanaged request keeps the credentials the sandbox sent, unless only the public
  // download exception admitted it; then no grant backs the target and credentials are cleared.
  if (authority.type === 'unmanaged')
    return {
      kind: 'forward',
      headers: withMethodOverrideClearing(
        authority.exception === 'public-scm-download'
          ? PUBLIC_SCM_DOWNLOAD_HEADERS
          : message.headers
      ),
    };
  let body: { contentType: string; body: Uint8Array } | undefined;
  if (message.body !== undefined) {
    const decoded = decodeBase64(message.body.base64);
    // Do not retain the base64 string alongside the decoded bytes across downstream RPCs.
    message.body.base64 = '';
    body = { contentType: message.body.contentType, body: decoded };
  }
  const rpcAuth = await withDownstreamDeadline(
    deadlineAt,
    'AWS stack proxy SCM token auth timed out',
    () => gitTokenRpcAuth(env, GIT_TOKEN_RPC_SCM_REDEMPTION_METHODS[authority.provider], ctx)
  );
  const redeemed = await withDownstreamDeadline(
    deadlineAt,
    'AWS stack proxy SCM capability redemption timed out',
    () =>
      redeemScmCapabilityHeaders(
        {
          method: message.method,
          url: message.url,
          ...(body === undefined ? {} : body),
        },
        env.GIT_TOKEN_SERVICE,
        { provider: authority.provider, capability: authority.capability },
        authority.outboundContainerId,
        rpcAuth
      )
  );
  if (!redeemed) return { kind: 'deny', status: 502 };
  return {
    kind: 'forward',
    headers: withMethodOverrideClearing(
      Object.entries(redeemed.headers).flatMap(([name, value]) =>
        value === undefined ? [] : [[name.toLowerCase(), value] as [string, string]]
      )
    ),
  };
}

type GitSignOutcome =
  | 'cloud_agent_git_commit_sign_signed'
  | 'cloud_agent_git_commit_sign_denied'
  | 'cloud_agent_git_commit_sign_failed';

/** One structured line per signing outcome. Never the handle, the commit or a user id. */
function logGitSign(fields: {
  outcome: GitSignOutcome;
  reason: string;
  sandboxId: string;
  sessionId?: string;
  provider?: string;
}): void {
  const line = logger.withFields({
    logTag: fields.outcome,
    reason: fields.reason,
    transport: 'aws-stack-proxy',
    sandboxId: fields.sandboxId,
    ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
    ...(fields.provider === undefined ? {} : { provider: fields.provider }),
  });
  if (fields.outcome === 'cloud_agent_git_commit_sign_signed')
    line.info('Personal commit signing request signed');
  else line.warn('Personal commit signing request failed');
}

/**
 * Signs one raw commit object for an AWS sandbox. The grant row is the proof; the Session DO
 * checks the handle and fence, and the Sandbox DO authenticates the proof against the live EC2
 * workspace before its unanimity and daily quota gates. Malformed bytes fail before either.
 */
async function answerGitSign(
  env: Env,
  grant: AwsStackProxyGrant | undefined,
  message: GitSignRequest,
  deadlineAt: number,
  ctx?: SecretsExecutionContext
): Promise<GitSignReply> {
  const deny = (
    status: 400 | 401 | 403 | 429 | 503,
    reason: string,
    sessionId?: string
  ): GitSignReply => {
    logGitSign({
      outcome:
        status === 503
          ? 'cloud_agent_git_commit_sign_failed'
          : 'cloud_agent_git_commit_sign_denied',
      reason,
      sandboxId: message.sandboxId,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
    return { type: 'git_sign_result', id: message.id, result: { kind: 'deny', status } };
  };

  if (grant === undefined) return deny(403, 'grant_missing');
  if (grant.build !== undefined) return deny(403, 'provider_unsupported');
  let commitBytes: Uint8Array;
  try {
    commitBytes = decodeBase64(message.commit.base64);
  } catch {
    return deny(400, 'malformed_payload');
  }
  // Do not retain the base64 string alongside the decoded bytes across downstream RPCs.
  message.commit.base64 = '';
  // A malformed commit or a tag object must cost no session read and no quota.
  const validation = validateGitCommitForSigning(commitBytes);
  if (!validation.ok) return deny(400, validation.reason);
  const issuer = resolveRuntimeHandleIssuer(env.RUNTIME_HANDLE_ISSUER);
  if (runtimeHandleVerificationMethod(issuer, message.handle) === null) {
    return deny(401, 'handle_invalid');
  }
  let claims;
  try {
    claims = await withDownstreamDeadline(
      deadlineAt,
      'AWS stack proxy signing authorization timed out',
      () => verifyRuntimeCredentialProxyHandle(env, message.handle, ctx)
    );
  } catch {
    return deny(503, 'session_authorization_unavailable');
  }
  if (claims === null || !('userId' in claims) || !isControlSession(claims.sessionId))
    return deny(401, 'handle_invalid');
  const proof: AwsEgressProof = { instanceId: grant.instanceId, allocationId: grant.allocationId };
  let authorization: SessionGitCommitSigningAuthorization;
  try {
    authorization = await withDownstreamDeadline<SessionGitCommitSigningAuthorization>(
      deadlineAt,
      'AWS stack proxy signing authorization timed out',
      () =>
        getSandboxSessionStub(env, claims.userId, claims.sessionId).authorizeAwsGitCommitSigning(
          message.handle,
          proof,
          grant.sandboxId
        )
    );
  } catch {
    return deny(503, 'session_authorization_unavailable', claims.sessionId);
  }
  if (authorization.type === 'unavailable')
    return deny(503, 'sandbox_authorization_unavailable', claims.sessionId);
  if (authorization.type === 'denied') {
    const status = gitCommitSigningDenialStatus(authorization);
    // The Sandbox DO logs its own denials with the sandbox and provider ids. Only a
    // Session DO denial, which has no provider, is logged here, so one attempt is
    // counted once.
    if (shouldLogGitCommitSigningDenial(authorization)) {
      logGitSign({
        outcome: 'cloud_agent_git_commit_sign_denied',
        reason: authorization.reason,
        sandboxId: message.sandboxId,
        sessionId: claims.sessionId,
      });
    }
    return { type: 'git_sign_result', id: message.id, result: { kind: 'deny', status } };
  }
  let result: Awaited<ReturnType<Env['GIT_COMMIT_SIGNER']['signGitCommit']>>;
  try {
    result = await withDownstreamDeadline(
      deadlineAt,
      'AWS stack proxy commit signing timed out',
      () =>
        env.GIT_COMMIT_SIGNER.signGitCommit({
          capability: authorization.capability,
          outboundContainerId: authorization.outboundContainerId,
          commitBytes,
        })
    );
  } catch {
    return deny(503, 'signer_unavailable', claims.sessionId);
  }
  if (!result.success) {
    return deny(
      result.reason === 'quota_exceeded'
        ? 429
        : result.reason === 'signing_unavailable'
          ? 503
          : 403,
      result.reason,
      claims.sessionId
    );
  }
  logGitSign({
    outcome: 'cloud_agent_git_commit_sign_signed',
    reason: 'signed',
    sandboxId: authorization.sandboxId,
    sessionId: claims.sessionId,
    provider: authorization.provider,
  });
  return {
    type: 'git_sign_result',
    id: message.id,
    result: { kind: 'signed', signature: result.signature },
  };
}

/**
 * Answers one audit, SCM or signing request from the stack proxy. A request without a matching
 * grant, or one whose owner fails, gets a refusal; the link and the stack's other grants are
 * unaffected.
 */
export async function answerStackProxyRequest(
  env: Env,
  grant: AwsStackProxyGrant | undefined,
  message: ProxyRequest,
  ctx?: SecretsExecutionContext
): Promise<AwsStackProxyWorkerMessage> {
  const fields = { sandboxId: message.sandboxId, allocationId: message.allocationId };
  const deadlineAt = Date.now() + AWS_EGRESS_CONTROL_TIMEOUT_MS;
  if (message.type === 'git_sign') {
    try {
      return await answerGitSign(env, grant, message, deadlineAt, ctx);
    } catch (error) {
      // The reply contract is a fixed refusal; log only the error class, never its message.
      logger
        .withFields({
          ...fields,
          logTag: 'cloud_agent_git_commit_sign_failed',
          reason: 'signing_handler_failed',
          errorName: error instanceof Error ? error.name : 'unknown',
        })
        .warn('AWS stack proxy signing request failed');
      return { type: 'git_sign_result', id: message.id, result: { kind: 'deny', status: 503 } };
    }
  }
  if (message.type === 'audit') {
    let accepted = false;
    try {
      accepted =
        grant !== undefined &&
        (
          await withDownstreamDeadline(deadlineAt, 'AWS stack proxy audit timed out', () =>
            owner(env, grant).audit(message.request)
          )
        ).ok;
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
        result = await withDownstreamDeadline(
          deadlineAt,
          'AWS stack proxy secret decision timed out',
          () =>
            owner(env, grant).resolveSecret({
              credential: message.credential,
              url: message.url,
              method: message.method,
            })
        );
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
    if (grant) result = await decideScm(env, grant, message, deadlineAt, ctx);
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
