import {
  GITHUB_EGRESS_GIT_AUDIENCE,
  GITHUB_EGRESS_REST_AUDIENCE,
  type GitHubEgressAudience,
} from '@kilocode/github-egress-client/contract';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { ConfigurationError, readConfig, type EgressConfig } from './config';
import { resolveDestination, systemLookup } from './destination';
import { createEgress, type EgressVerifier } from './egress';
import { createEgressServer } from './server';
import { createUpstream } from './upstream';

/**
 * The egress process. It listens on a private instance port behind the load balancer, which
 * terminates TLS. Configuration is non-secret; the README lists every variable and its default.
 */

const AUDIENCES: readonly GitHubEgressAudience[] = [
  GITHUB_EGRESS_REST_AUDIENCE,
  GITHUB_EGRESS_GIT_AUDIENCE,
];

function write(line: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
}

function main(): void {
  let config: EgressConfig;
  try {
    config = readConfig(process.env);
  } catch (error) {
    write({
      event: 'github_egress_configuration_invalid',
      code: error instanceof ConfigurationError ? error.variable : 'unknown',
    });
    process.exitCode = 1;
    return;
  }

  const verifiers: EgressVerifier[] = config.environments.flatMap(environment =>
    AUDIENCES.map(audience => ({
      issuer: STS_ISSUERS[environment],
      environment,
      audience,
      verifier: createVerifier({
        audience,
        environment,
        resourceMetadataUrl: `${config.publicUrl}/.well-known/oauth-protected-resource`,
        sts: {
          issuer: STS_ISSUERS[environment],
          ...(config.stsAdditionalIssuers.length === 0
            ? {}
            : { additionalIssuers: config.stsAdditionalIssuers }),
          jwks: httpJwksSource(STS_ISSUERS[environment]),
        },
      }),
    }))
  );

  const upstream = createUpstream({
    resolve: hostname => resolveDestination(hostname, systemLookup),
    connectTimeoutMs: config.connectTimeoutMs,
    upstreamTimeoutMs: config.upstreamTimeoutMs,
    maxResponseBytes: config.maxResponseBytes,
  });

  const egress = createEgress({
    verifiers,
    forward: upstream,
    limits: config.limits,
    log: write,
    // The process outlives every request, so a background key refresh only needs to stay
    // referenced.
    waitUntil: promise => void promise.catch(() => undefined),
  });

  const server = createEgressServer(egress, () => write({ event: 'github_egress_internal_error' }));
  server.on('error', error => {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    write({
      event: server.listening ? 'github_egress_server_error' : 'github_egress_listen_failed',
      code,
    });
    process.exitCode = 1;
  });
  server.listen(config.port, '0.0.0.0', () => {
    write({
      event: 'github_egress_started',
      port: config.port,
      environments: config.environments,
    });
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => server.close(() => process.exit(0)));
  }
}

main();
