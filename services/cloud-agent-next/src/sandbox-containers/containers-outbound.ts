import { WorkerEntrypoint } from 'cloudflare:workers';
import { handleManagedScmOutbound } from '../sandbox-outbound.js';
import { withRuntimeProxyOrigin } from '../runtime-credential-proxy-origin.js';
import { EgressAuditRequestSchema } from '../shared/egress-audit.js';
import { getSentryConfig } from '../shared/sentry.js';
import { nativeEgressAllowlistSchema } from '../sandbox-control/egress-policy.js';
import { decodeCloudflareProviderRef } from '../sandbox-control/provider-ref.js';
import { nativeEgressPolicySchema } from './egress-policy.js';
import { isolatedRepositoryOutbound } from './isolated-repository-outbound.js';
import { egressAuditStore, proxySandboxEgress } from '../egress/sandbox-egress.js';
import { substituteNetworkSecrets } from '../network-secrets/substitution.js';
import {
  resolveOutboundCredential,
  resolveOutboundCredentials,
  type OutboundCredentialTarget,
} from '../sandbox-control/resolve-outbound-credential.js';
import type { CloudAgentNextSecretsEnv } from '../secrets.js';
import {
  isWebSocketUpgrade,
  logContainerEgressWebSocketAttempt,
} from './containers-outbound-diagnostics.js';

type SentryEnv = Parameters<typeof getSentryConfig>[0];

export type ContainersOutboundEnv = Cloudflare.Env & CloudAgentNextSecretsEnv & SentryEnv;

/** The configured Sentry envelope endpoint, which the runtime may reach in every egress mode. */
function trustedSentryEnvelopeHostname(request: Request, env: SentryEnv): string | undefined {
  const sentry = getSentryConfig(env);
  if (!sentry || request.method !== 'POST') return undefined;
  const dsn = new URL(sentry.dsn);
  const url = new URL(request.url);
  return url.origin === dsn.origin &&
    !url.username &&
    !url.password &&
    url.pathname === `/api${dsn.pathname}/envelope/`
    ? dsn.hostname
    : undefined;
}

export type ContainersOutboundProps = {
  containerId: string;
  egressAllowlist?: string[];
  egressAudit?: boolean;
  allocationRef?: string;
  credentialTarget?: OutboundCredentialTarget;
  isolatedReadOnlyRepository?: string;
};

const outboundCredentialTargets: ReadonlySet<string> = new Set<string>([
  'sandbox',
  'environment-build',
]);

export class ContainersOutbound extends WorkerEntrypoint<
  ContainersOutboundEnv,
  ContainersOutboundProps
> {
  async fetch(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) return this.handleRequest(request);
    const startedAt = Date.now();
    let status = 0;
    let threw = false;
    try {
      const response = await this.handleRequest(request);
      status = response.status;
      return response;
    } catch (error) {
      threw = true;
      throw error;
    } finally {
      logContainerEgressWebSocketAttempt({
        request,
        status,
        durationMs: Date.now() - startedAt,
        threw,
      });
    }
  }

  private async handleRequest(request: Request): Promise<Response> {
    const {
      containerId,
      egressAllowlist,
      egressAudit,
      allocationRef,
      credentialTarget,
      isolatedReadOnlyRepository,
    } = this.ctx.props;
    if (
      (egressAudit !== undefined && typeof egressAudit !== 'boolean') ||
      (egressAudit === true &&
        !EgressAuditRequestSchema.shape.allocationRef.safeParse(allocationRef).success)
    ) {
      return new Response('Egress audit unavailable', { status: 502 });
    }
    if (credentialTarget !== undefined && !outboundCredentialTargets.has(credentialTarget)) {
      return new Response('SCM authorization unavailable', { status: 502 });
    }
    if (!containerId) {
      return new Response('SCM authorization unavailable', { status: 502 });
    }
    if (isolatedReadOnlyRepository !== undefined) {
      const policy = nativeEgressPolicySchema.safeParse({
        allocationRef,
        allowlist: egressAllowlist,
        egressAudit,
        isolatedReadOnlyRepository,
      });
      const ref = decodeCloudflareProviderRef(allocationRef ?? null);
      if (!policy.success || !ref?.containment || credentialTarget !== 'sandbox') {
        return new Response('Egress policy unavailable', { status: 502 });
      }
      return isolatedRepositoryOutbound({
        request,
        env: this.env,
        ctx: this.ctx,
        containerId,
        sandboxId: ref.sandboxId,
        repository: isolatedReadOnlyRepository,
      });
    }
    const policy = nativeEgressAllowlistSchema.optional().safeParse(egressAllowlist);
    if (!policy.success) {
      return new Response('Egress policy unavailable', { status: 502 });
    }
    const sentryHostname =
      policy.data === undefined ? undefined : trustedSentryEnvelopeHostname(request, this.env);
    // The pinned allowlist stays unchanged; only this request may reach the envelope host.
    const allowlist =
      policy.data === undefined || sentryHostname === undefined
        ? policy.data
        : (nativeEgressAllowlistSchema.safeParse([...policy.data, sentryHostname]).data ??
          policy.data);
    const stamped =
      typeof request.headers?.has === 'function'
        ? await withRuntimeProxyOrigin(request, this.env, containerId, this.ctx)
        : request;
    return proxySandboxEgress(
      stamped,
      this.env,
      {
        ...(allowlist === undefined ? {} : { allowlist }),
        routeNetworkSecrets: request =>
          substituteNetworkSecrets(
            request,
            credentialTarget === undefined ? { containerId } : { containerId, credentialTarget },
            input => resolveOutboundCredential(this.env, input),
            input => resolveOutboundCredentials(this.env, input)
          ),
        ...(egressAudit === true && allocationRef !== undefined
          ? {
              audit: {
                allocationRef,
                store: () => egressAuditStore(this.env, { containerId }),
              },
            }
          : {}),
      },
      upstream =>
        handleManagedScmOutbound(upstream, this.env, {
          containerId,
          ...(credentialTarget === undefined ? {} : { credentialTarget }),
          executionCtx: this.ctx,
        })
    );
  }
}
