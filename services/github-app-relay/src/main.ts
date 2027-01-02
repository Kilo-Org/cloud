import { realpathSync } from 'node:fs';
import type { Server } from 'node:http';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STS_GITHUB_APP_RELAY_STS_MINT, STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource } from '@kilocode/verify';
import relayConfig from '../deploy/config.json';
import { createRelay, type RelayDeps, type RelayLog, type StsVerifier } from './relay';
import { createRelayServer, type RelayInternalErrorLog } from './server';
import type { RelayRevokeFailureLog } from './sts-github-app';

/**
 * The GitHub App relay process (deploy/github-app-relay.service). Configuration is non-secret:
 * - `RELAY_PUBLIC_URL`: public origin for RFC 9728 challenges (default from `deploy/config.json`).
 * - `RELAY_LOOPBACK_HOST`: loopback interface to bind (default from `deploy/config.json`).
 * - `RELAY_PORT`: loopback port Caddy proxies to (default from `deploy/config.json`).
 */

const environments = ['production'] as const;
export const RELAY_DEFAULTS = {
  publicUrl: relayConfig.publicOrigin,
  loopbackHost: relayConfig.loopbackHost,
  port: relayConfig.loopbackPort,
} as const;
/** Above the server's 30 s request timeout, so draining requests can finish normally. */
const SERVER_CLOSE_TIMEOUT_MS = 35_000;
/** Above the 10 s compensating revocation deadline, so waitUntil tasks settle normally. */
const BACKGROUND_DRAIN_TIMEOUT_MS = 15_000;

function isLoopbackHost(host: string): boolean {
  const family = isIP(host);
  if (family === 4) return host.startsWith('127.');
  if (family === 6) return new URL(`http://[${host}]`).hostname === '[::1]';
  return false;
}

const writeLog = (line: RelayLog | RelayInternalErrorLog | RelayRevokeFailureLog) =>
  process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);

export type StartRelayOptions = {
  publicUrl?: string;
  loopbackHost?: string;
  port?: number;
  verifiers?: readonly StsVerifier[];
  fetch?: RelayDeps['fetch'];
  log?: (line: RelayLog | RelayInternalErrorLog | RelayRevokeFailureLog) => void;
  onListening?: (port: number) => void;
  now?: () => number;
  exit?: (code: number) => void;
  maxInFlight?: number;
  timeoutMs?: number;
  armDeadline?: RelayDeps['armDeadline'];
  serverCloseTimeoutMs?: number;
  drainTimeoutMs?: number;
};

export type RunningRelay = {
  server: Server;
  shutdown: () => Promise<void>;
  /** Removes this instance's signal listeners; production exits before this is needed. */
  dispose: () => void;
};

function closeServer(server: Server, timeoutMs: number): Promise<void> {
  return new Promise<void>(resolveClose => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveClose();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections();
      finish();
    }, timeoutMs);
    // A stalled client must not keep the process alive past the exit bound.
    timer.unref();
    try {
      // Node reports ERR_SERVER_NOT_RUNNING if cleanup already closed it; either way it is closed.
      server.close(() => finish());
    } catch {
      finish();
    }
  });
}

async function drainBackground(
  active: ReadonlySet<Promise<void>>,
  timeoutMs: number
): Promise<void> {
  if (active.size === 0) return;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolveDeadline => {
    timer = setTimeout(() => {
      expired = true;
      resolveDeadline();
    }, timeoutMs);
    timer.unref();
  });
  try {
    while (!expired && active.size > 0) {
      await Promise.race([Promise.all([...active]), deadline]);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function startRelay(options: StartRelayOptions = {}): RunningRelay {
  const publicUrl = options.publicUrl ?? process.env.RELAY_PUBLIC_URL ?? RELAY_DEFAULTS.publicUrl;
  const loopbackHost =
    options.loopbackHost || process.env.RELAY_LOOPBACK_HOST || RELAY_DEFAULTS.loopbackHost;
  if (!isLoopbackHost(loopbackHost)) {
    throw new Error(
      `loopbackHost must be a loopback IP address (127.0.0.0/8 or ::1): ${loopbackHost}`
    );
  }
  const port = options.port ?? Number(process.env.RELAY_PORT ?? String(RELAY_DEFAULTS.port));
  const log = options.log ?? writeLog;
  const fetchImpl = options.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const serverCloseTimeoutMs = options.serverCloseTimeoutMs ?? SERVER_CLOSE_TIMEOUT_MS;
  const drainTimeoutMs = options.drainTimeoutMs ?? BACKGROUND_DRAIN_TIMEOUT_MS;
  const verifiers =
    options.verifiers ??
    environments.map(environment => {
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

  const activeBackground = new Set<Promise<void>>();
  // Track background compensations so shutdown can drain them, while containing rejections.
  const waitUntil = (promise: Promise<unknown>): void => {
    const tracked: Promise<void> = Promise.resolve(promise)
      .catch(() => undefined)
      .then(() => {
        activeBackground.delete(tracked);
      });
    activeBackground.add(tracked);
  };

  const relay = createRelay({
    verifiers,
    fetch: fetchImpl,
    log,
    onRevokeFailure: log,
    waitUntil,
    now: options.now,
    maxInFlight: options.maxInFlight,
    timeoutMs: options.timeoutMs,
    armDeadline: options.armDeadline,
  });

  const server = createRelayServer(relay, { onInternalError: log, now: options.now });
  const announce =
    options.onListening ??
    ((boundPort: number) => {
      process.stdout.write(
        `${JSON.stringify({ at: new Date().toISOString(), listening: boundPort, environments })}\n`
      );
    });
  server.listen(port, loopbackHost, () => {
    const address = server.address();
    const boundPort = typeof address === 'object' && address !== null ? address.port : port;
    announce(boundPort);
  });

  let shutdownPromise: Promise<void> | null = null;
  let exited = false;
  const exitOnce = (code: number): void => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    shutdownPromise = (async () => {
      try {
        await closeServer(server, serverCloseTimeoutMs);
        await drainBackground(activeBackground, drainTimeoutMs);
      } finally {
        exitOnce(0);
      }
    })();
    return shutdownPromise;
  };
  const onSignal = (): void => {
    void shutdown().catch(() => undefined);
  };
  // Keep ON listeners (not ONCE): duplicate OS signals must not restore default termination.
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  };

  return { server, shutdown, dispose };
}

function invokedAsMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return resolve(entry) === fileURLToPath(moduleUrl);
  }
}

if (invokedAsMain(import.meta.url)) startRelay();
