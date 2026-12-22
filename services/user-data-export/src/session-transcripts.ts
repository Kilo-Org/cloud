import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_SESSION_INGEST_SESSION_EXPORT_READ,
} from '@kilocode/sts-contracts';
import { readStsToken, type StsBinding } from '@kilocode/worker-utils/sts-sender';
import { userDataExportBrokerProof, type UserDataExportSecretsEnv } from './secrets';

export const SESSION_TRANSCRIPT_SOURCE = 'session_transcripts';
const SESSION_INGEST_ORIGIN = SESSION_INGEST_PRODUCTION_ORIGIN;
export const USER_DATA_EXPORT_SESSION_EXPORT_PATH =
  '/internal/user-data-export/session/:sessionId/export';

/** Fixed-name failures: no identifier, URL or stream content is carried by the error. */
export class SessionTranscriptUnavailableError extends Error {
  constructor() {
    super('Session transcript source is unavailable');
    this.name = 'SessionTranscriptUnavailableError';
  }
}

export class SessionTranscriptReadError extends Error {
  constructor() {
    super('Session transcript read failed');
    this.name = 'SessionTranscriptReadError';
  }
}

/**
 * The live session row or Durable Object is gone even though the frozen warehouse
 * snapshot listed it. Callers treat this as snapshot skew for that session rather than
 * as a failure of the whole transcript source.
 */
export class SessionTranscriptNotFoundError extends Error {
  constructor() {
    super('Session transcript not found');
    this.name = 'SessionTranscriptNotFoundError';
  }
}

export type SessionTranscriptRequest = {
  sessionId: string;
  kiloUserId: string;
  /** Present only for an organization export; absent for a personal subject export. */
  organizationId?: string;
};

export type SessionTranscriptReader = ((request: SessionTranscriptRequest) => Promise<string>) & {
  /** False when the deployment bindings needed to mint a token or call the route are absent. */
  isAvailable?: () => boolean;
};

export type SessionTranscriptEnv = Pick<
  UserDataExportSecretsEnv,
  'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'
> & {
  STS?: StsBinding;
  SESSION_INGEST?: Fetcher;
};

/**
 * Build the reader the export adapter uses to fetch one session's canonical transcript from
 * Session Ingest. The service binding call carries both a dedicated STS scope token and the
 * binding caller props; the route verifies both plus the live owner/tenant before reading the
 * Durable Object or any R2-backed body.
 */
export function createSessionIngestTranscriptReader(
  env: SessionTranscriptEnv
): SessionTranscriptReader {
  const isAvailable = () => env.SESSION_INGEST !== undefined && env.STS !== undefined;
  const reader: SessionTranscriptReader = async request => {
    const binding = env.SESSION_INGEST;
    if (binding === undefined || env.STS === undefined) {
      throw new SessionTranscriptUnavailableError();
    }

    let token: string;
    try {
      const read = await readStsToken(
        env.STS,
        {
          audience: STS_SESSION_INGEST_SESSION_EXPORT_READ.audience,
          scope: STS_SESSION_INGEST_SESSION_EXPORT_READ.scope,
        },
        undefined,
        { brokerProof: userDataExportBrokerProof(env) }
      );
      if (read.kind !== 'token') throw new SessionTranscriptUnavailableError();
      token = read.token;
    } catch (error) {
      if (error instanceof SessionTranscriptUnavailableError) throw error;
      throw new SessionTranscriptUnavailableError();
    }

    const path = USER_DATA_EXPORT_SESSION_EXPORT_PATH.replace(
      ':sessionId',
      encodeURIComponent(request.sessionId)
    );
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'x-kilo-user-id': request.kiloUserId,
    };
    if (request.organizationId !== undefined) {
      headers['x-kilo-organization-id'] = request.organizationId;
    }

    let response: Response;
    try {
      response = await binding.fetch(`${SESSION_INGEST_ORIGIN}${path}`, {
        method: 'GET',
        headers,
        redirect: 'manual',
      });
    } catch {
      throw new SessionTranscriptReadError();
    }
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      throw status === 404
        ? new SessionTranscriptNotFoundError()
        : new SessionTranscriptReadError();
    }
    try {
      return await response.text();
    } catch {
      throw new SessionTranscriptReadError();
    }
  };
  reader.isAvailable = isAvailable;
  return reader;
}
