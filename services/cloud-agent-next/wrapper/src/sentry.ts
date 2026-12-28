import type * as Sentry from '@sentry/bun';
import { getSentryConfig, SENTRY_ERROR_OPTIONS } from '../../src/shared/sentry.js';

export const WRAPPER_SENTRY_FLUSH_TIMEOUT_MS = 1_000;

export type WrapperSentryContext = {
  operation: 'uncaught_exception' | 'unhandled_rejection' | 'startup';
  sessionId?: string;
  wrapperRunId?: string;
  allocationId?: string;
  wrapperInstanceId?: string;
  providerInstanceId?: string;
  exitCode?: number;
};

export type WrapperSentryReporter = {
  capture(error: unknown, context: WrapperSentryContext): string | undefined;
  flush(): Promise<void>;
};

export async function createWrapperSentryReporter(options: {
  env: { CLOUD_AGENT_SENTRY_DSN?: string; CLOUD_AGENT_SENTRY_ENVIRONMENT?: string };
  log: (message: string) => void;
  transport?: Sentry.BunOptions['transport'];
}): Promise<WrapperSentryReporter> {
  let client: Sentry.NodeClient | undefined;
  let sdk: typeof Sentry | undefined;
  const logDiagnostic = (message: string) => {
    try {
      options.log(message);
    } catch {
      // Diagnostic logging must never interfere with crash reporting.
    }
  };
  let transportInitializationFailed = false;
  try {
    const config = getSentryConfig(options.env);
    if (config) {
      sdk = await import('@sentry/bun');
      const { applySdkMetadata } = await import('@sentry/core');
      const sentryGlobal: typeof globalThis & { SENTRY_RELEASE?: { id?: string } } = globalThis;
      const baseTransport = options.transport ?? sdk.makeFetchTransport;
      const transport: NonNullable<Sentry.BunOptions['transport']> = transportOptions => {
        let created: ReturnType<typeof baseTransport>;
        try {
          created = baseTransport(transportOptions);
        } catch (error) {
          transportInitializationFailed = true;
          logDiagnostic('wrapper Sentry failure stage=transport reason=init');
          throw error;
        }
        if (!created) return created;
        const send = created.send.bind(created);
        created.send = async envelope => {
          try {
            return await send(envelope);
          } catch (error) {
            logDiagnostic('wrapper Sentry failure stage=transport reason=send');
            throw error;
          }
        };
        return created;
      };
      const clientOptions: ConstructorParameters<typeof Sentry.NodeClient>[0] = {
        ...config,
        ...SENTRY_ERROR_OPTIONS,
        integrations: [],
        transport,
        stackParser: sdk.defaultStackParser,
        release: sentryGlobal.SENTRY_RELEASE?.id,
        runtime: { name: 'bun', version: Bun.version },
        includeServerName: false,
        sendClientReports: false,
        debug: false,
      };
      applySdkMetadata(clientOptions, 'bun');
      // SDK init installs Vercel signal hooks even with default integrations disabled.
      client = new sdk.NodeClient(clientOptions);
      client.init();
      // v11 keeps a client whose transport factory failed instead of throwing from
      // init(). Without a transport the client cannot send, so report nothing.
      if (!client.getTransport()) {
        if (!transportInitializationFailed) {
          logDiagnostic('wrapper Sentry failure stage=transport reason=missing');
        }
        client = undefined;
      }
    }
  } catch {
    client = undefined;
    if (!transportInitializationFailed) {
      logDiagnostic('wrapper Sentry failure stage=init');
    }
  }

  return {
    capture(error, context) {
      if (!client || !sdk) return undefined;
      try {
        const scope = new sdk.Scope();
        scope.setClient(client);
        scope.setContext('cloud_agent', { ...context, component: 'wrapper' });
        const eventId = scope.captureException(
          error instanceof Error ? error : new Error('Non-Error wrapper failure')
        );
        options.log(`wrapper Sentry eventId=${eventId} operation=${context.operation}`);
        return eventId;
      } catch {
        logDiagnostic('wrapper Sentry failure stage=capture');
        return undefined;
      }
    },
    async flush() {
      if (!client) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const flushed = await Promise.race([
          client.flush(WRAPPER_SENTRY_FLUSH_TIMEOUT_MS),
          new Promise<undefined>(resolve => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve(undefined);
            }, WRAPPER_SENTRY_FLUSH_TIMEOUT_MS);
          }),
        ]);
        if (timedOut) {
          logDiagnostic('wrapper Sentry failure stage=flush reason=timeout');
        } else if (flushed === false) {
          logDiagnostic('wrapper Sentry failure stage=flush reason=unsuccessful');
        }
      } catch {
        logDiagnostic('wrapper Sentry failure stage=flush reason=rejected');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
