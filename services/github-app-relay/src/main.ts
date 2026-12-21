import { STS_GITHUB_APP_RELAY_STS_MINT, STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import { createRelay, type RelayLog, type StsVerifier } from './relay';
import { createRelayServer, type RelayInternalErrorLog } from './server';

/**
 * The GitHub App relay process (deploy/github-app-relay.service). Configuration is non-secret:
 * - `RELAY_PUBLIC_URL`: public origin for RFC 9728 challenges (default
 *   `https://github-app-relay.kiloapps.io`).
 * - `RELAY_PORT`: loopback port Caddy proxies to (default 8080).
 */

const environments = ['production'] as const;
const publicUrl = process.env.RELAY_PUBLIC_URL ?? 'https://github-app-relay.kiloapps.io';
const port = Number(process.env.RELAY_PORT ?? '8080');

const verifiers: StsVerifier[] = environments.map(environment => {
  return {
    issuer: STS_ISSUERS[environment],
    environment,
    verifier: createVerifier({
      audience: STS_GITHUB_APP_RELAY_STS_MINT.audience,
      environment,
      resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource`,
      sts: {
        issuer: STS_ISSUERS[environment],
        jwks: httpJwksSource(STS_ISSUERS[environment]),
      },
    }),
  };
});

const writeLog = (line: RelayLog | RelayInternalErrorLog) =>
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);

const relay = createRelay({
  verifiers,
  fetch: (url, init) => fetch(url, init),
  log: writeLog,
  // The process outlives every request, so a background refresh only needs to stay referenced.
  waitUntil: promise => void promise.catch(() => undefined),
});

const server = createRelayServer(relay, { onInternalError: writeLog });
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), listening: port, environments })}\n`
  );
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
