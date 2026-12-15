import {
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_ISSUERS,
  stsAdditionalIssuers,
} from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { parseRelayEnvironments } from './environments';
import { createRelay, type StsVerifier } from './relay';
import { createRelayServer } from './server';

/**
 * The GitHub App relay process (deploy/github-app-relay.service). Configuration is non-secret:
 * - `RELAY_STS_ENVIRONMENTS`: comma-separated STS environments (default `production`); only
 *   `production` is accepted, and only its verifier authorizes `/sts-github-app/*` routes.
 * - `RELAY_PUBLIC_URL`: public origin for RFC 9728 challenges (default
 *   `https://github-app-relay.kiloapps.io`).
 * - `RELAY_PORT`: loopback port Caddy proxies to (default 8080).
 */

const environments = parseRelayEnvironments(process.env.RELAY_STS_ENVIRONMENTS ?? 'production');
const publicUrl = process.env.RELAY_PUBLIC_URL ?? 'https://github-app-relay.kiloapps.io';
const port = Number(process.env.RELAY_PORT ?? '8080');

const verifiers: StsVerifier[] = environments.map(environment => {
  const additionalIssuers = stsAdditionalIssuers(
    environment,
    STS_ISSUERS[environment],
    process.env.STS_ISSUER_SECONDARY
  );
  if (additionalIssuers === null) {
    throw new Error('STS_ISSUER_SECONDARY must be a clean origin beside the STS issuer');
  }
  return {
    issuer: STS_ISSUERS[environment],
    environment,
    verifier: createVerifier({
      audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
      environment,
      resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource`,
      sts: {
        issuer: STS_ISSUERS[environment],
        ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
        jwks: httpJwksSource(STS_ISSUERS[environment]),
      },
    }),
  };
});

const relay = createRelay({
  verifiers,
  fetch: (url, init) => fetch(url, init),
  log: line =>
    process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  // The process outlives every request, so a background refresh only needs to stay referenced.
  waitUntil: promise => void promise.catch(() => undefined),
});

const server = createRelayServer(relay);
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), listening: port, environments })}\n`
  );
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
