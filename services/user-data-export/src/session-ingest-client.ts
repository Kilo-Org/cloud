import type {
  CliSessionsV2ExportPage,
  SessionClosedTurnExportPage,
  SessionTranscriptExportPage,
  UserDataExportPageParams,
} from './session-ingest-types';
import { STS_SESSION_INGEST_RPC_USER_DATA_EXPORT } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { userDataExportBrokerProof, type UserDataExportSecretsEnv } from './secrets';
import type { SessionIngestExportClient } from './source-adapters';

/** The `UserDataExportRPC` service binding exposed by session-ingest. */
export type SessionIngestBinding = {
  listCliSessionsV2Page: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<CliSessionsV2ExportPage>;
  listSessionClosedTurnsPage: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<SessionClosedTurnExportPage>;
  readSessionTranscriptsPage: (
    params: UserDataExportPageParams,
    auth?: string
  ) => Promise<SessionTranscriptExportPage>;
};

export type SessionIngestClientEnv = UserDataExportSecretsEnv & {
  SESSION_INGEST?: SessionIngestBinding;
};

type MintBindingForRead = NonNullable<Parameters<typeof readStsToken>[0]>;

function canMint(binding: unknown): binding is MintBindingForRead {
  return (
    typeof binding === 'object' &&
    binding !== null &&
    'mintTokens' in binding &&
    typeof (binding as { mintTokens?: unknown }).mintTokens === 'function'
  );
}

const STS_UNAVAILABLE = 'Session ingest STS token unavailable';

async function sessionIngestToken(env: SessionIngestClientEnv): Promise<string> {
  if (!canMint(env.STS)) throw new Error(STS_UNAVAILABLE);
  let read: Awaited<ReturnType<typeof readStsToken>>;
  try {
    read = await readStsToken(env.STS, STS_SESSION_INGEST_RPC_USER_DATA_EXPORT, undefined, {
      brokerProof: userDataExportBrokerProof(env),
    });
  } catch {
    throw new Error(STS_UNAVAILABLE);
  }
  if (read.kind !== 'token') throw new Error(STS_UNAVAILABLE);
  return read.token;
}

function requireBinding(env: SessionIngestClientEnv): SessionIngestBinding {
  if (!env.SESSION_INGEST) {
    throw new Error('Session ingest export binding is unavailable');
  }
  return env.SESSION_INGEST;
}

/**
 * Build the adapter-facing session-ingest client. Every call mints (or reuses the held)
 * dedicated `session-ingest:rpc.user-data-export` STS token and sends it as the RPC's
 * trailing auth argument. Failure messages never include a token or response body.
 */
export function createSessionIngestExportClient(
  env: SessionIngestClientEnv
): SessionIngestExportClient {
  return {
    async listCliSessionsV2Page(params) {
      const binding = requireBinding(env);
      return binding.listCliSessionsV2Page(params, await sessionIngestToken(env));
    },
    async listSessionClosedTurnsPage(params) {
      const binding = requireBinding(env);
      return binding.listSessionClosedTurnsPage(params, await sessionIngestToken(env));
    },
    async readSessionTranscriptsPage(params) {
      const binding = requireBinding(env);
      return binding.readSessionTranscriptsPage(params, await sessionIngestToken(env));
    },
  };
}
