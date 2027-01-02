import { z } from 'zod';
import {
  isControlPlaneCredential,
  parseControlPlaneCredential,
} from './sandbox-control/managed-credential.js';
import {
  resolveOutboundCredential,
  type OutboundCredentialTarget,
} from './sandbox-control/resolve-outbound-credential.js';
import {
  classifyScmAuthorization,
  type ResolvedScmCapability,
} from './scm-broker/authorization.js';
import { CONTAINER_OUTBOUND_REQUEST_BODY_LIMIT_BYTES } from './scm-broker/container-outbound-body-limit.js';
import { getSafeRequestLogFields, logDiagnostic } from './scm-broker/diagnostics.js';
import {
  forwardResolvedScmCapability,
  type ScmForwardingOptions,
} from './scm-broker/managed-forwarding.js';
import { GIT_TOKEN_RPC_SCM_REDEMPTION_METHODS } from '@kilocode/sts-contracts';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { gitTokenRpcAuth } from './services/git-token-rpc-auth.js';

export { MANAGED_SCM_OUTBOUND_HANDLER } from './sandbox-id.js';

const resolvedControlCredentialSchema = z.object({ credential: z.string().min(1) }).strict();

type ManagedScmOutboundContext = {
  containerId: string;
  credentialTarget?: OutboundCredentialTarget;
  requireReadOnlyGitHub?: true;
  /** Keeps an STS token renewal for the redemption RPC alive after the request ends. */
  executionCtx?: ServiceTokensExecutionContext;
};

/** This handler is the only managed SCM hop behind the container outbound body cap. */
const CONTAINER_OUTBOUND_FORWARDING: ScmForwardingOptions = {
  containerOutboundRequestBodyLimitBytes: CONTAINER_OUTBOUND_REQUEST_BODY_LIMIT_BYTES,
};

/** Adds the redemption RPC's STS token when this deployment can mint one. */
async function containerOutboundForwarding(
  env: Cloudflare.Env,
  provider: ResolvedScmCapability['provider'],
  ctx: ServiceTokensExecutionContext | undefined
): Promise<ScmForwardingOptions> {
  const rpcAuth = await gitTokenRpcAuth(env, GIT_TOKEN_RPC_SCM_REDEMPTION_METHODS[provider], ctx);
  return rpcAuth === undefined
    ? CONTAINER_OUTBOUND_FORWARDING
    : { ...CONTAINER_OUTBOUND_FORWARDING, rpcAuth };
}

async function handleControlPlaneOutbound(
  request: Request,
  env: Cloudflare.Env,
  capability: ResolvedScmCapability,
  ctx: ManagedScmOutboundContext
): Promise<Response> {
  request.signal.throwIfAborted();
  // The resolver routes the alias by its scope: a sandbox or an environment builder.
  if (!parseControlPlaneCredential(capability.capability)) {
    return new Response('SCM authorization unavailable', { status: 502 });
  }

  try {
    const resolved = resolvedControlCredentialSchema.safeParse(
      await resolveOutboundCredential(env, {
        credential: capability.capability,
        outboundContainerId: ctx.containerId,
        url: request.url,
        method: request.method,
        ...(ctx.credentialTarget === undefined ? {} : { credentialTarget: ctx.credentialTarget }),
      })
    );
    request.signal.throwIfAborted();
    if (!resolved.success) {
      return new Response('SCM authorization unavailable', { status: 502 });
    }
    const { credential } = resolved.data;
    const expectedPrefix = CURRENT_CAPABILITY_PREFIX[capability.provider];
    if (
      !credential.startsWith(expectedPrefix) ||
      credential.length === expectedPrefix.length ||
      /\s/.test(credential)
    ) {
      return new Response('SCM authorization unavailable', { status: 502 });
    }

    const options = await containerOutboundForwarding(env, capability.provider, ctx.executionCtx);
    request.signal.throwIfAborted();
    return await forwardResolvedScmCapability(
      request,
      env.GIT_TOKEN_SERVICE,
      { provider: capability.provider, capability: credential },
      ctx.containerId,
      ctx.requireReadOnlyGitHub ? { ...options, requireReadOnlyGitHub: true } : options
    );
  } catch {
    request.signal.throwIfAborted();
    return new Response('SCM authorization unavailable', { status: 502 });
  }
}

export function handleManagedScmOutbound(
  request: Request,
  env: Cloudflare.Env,
  ctx: ManagedScmOutboundContext
): Promise<Response> {
  const authorization = classifyScmAuthorization({
    authorization: request.headers.get('Authorization'),
    privateToken: request.headers.get('PRIVATE-TOKEN'),
  });
  if (ctx.requireReadOnlyGitHub) {
    if (
      authorization.type !== 'managed' ||
      authorization.value.provider !== 'github' ||
      !isControlPlaneCredential(authorization.value.capability)
    ) {
      return Promise.resolve(new Response('SCM authorization denied', { status: 403 }));
    }
    return handleControlPlaneOutbound(request, env, authorization.value, ctx);
  }
  const safeRequestLogFields = getSafeRequestLogFields(request);
  if (safeRequestLogFields.client === 'github-cli') {
    logDiagnostic(
      'debug',
      {
        ...safeRequestLogFields,
        authorizationClass: authorization.authorizationClass,
        outboundContainerId: ctx.containerId,
      },
      'Observed GitHub CLI outbound request'
    );
  }
  if (authorization.type === 'denied') {
    return Promise.resolve(new Response('SCM authorization unavailable', { status: 502 }));
  }
  if (authorization.type === 'unmanaged') return fetch(request);
  const capability = authorization.value;
  if (isControlPlaneCredential(capability.capability)) {
    return handleControlPlaneOutbound(request, env, capability, ctx);
  }
  try {
    request.signal.throwIfAborted();
  } catch (error) {
    return Promise.reject(error);
  }
  return containerOutboundForwarding(env, capability.provider, ctx.executionCtx).then(options => {
    request.signal.throwIfAborted();
    return forwardResolvedScmCapability(
      request,
      env.GIT_TOKEN_SERVICE,
      capability,
      ctx.containerId,
      options
    );
  });
}
