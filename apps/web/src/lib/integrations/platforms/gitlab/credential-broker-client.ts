import 'server-only';

import { z } from 'zod';
import { toUnenrolledGitTokenPath } from '@kilocode/worker-utils/git-token-assertion';
import { GIT_TOKEN_SERVICE_API_URL } from '@kilocode/web-shared/lib/config.server';
import { gitTokenServiceAuth } from '../git-token-service-auth';
import { gitLabForgeBearer, type GitLabCredentialActor } from './forge-grant';

export type { GitLabCredentialActor };

const GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES = 16_384;
const GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS = 30_000;

export const GitLabCredentialSelectorSchema = z.discriminatedUnion('credential', [
  z
    .object({
      credential: z.literal('integration'),
      integrationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      credential: z.literal('project-exact'),
      integrationId: z.uuid(),
      projectId: z.string().regex(/^[1-9][0-9]*$/),
    })
    .strict(),
]);

export const GitLabCredentialBrokerResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      token: z.string().min(1).max(10_000),
      instanceUrl: z.url().max(2048),
      glabIsOAuth2: z.boolean(),
      // The exact credential the broker released, for a project-exact read.
      credentialId: z.uuid().optional(),
      credentialVersion: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ status: z.literal('invalid_request') }).strict(),
  z.object({ status: z.literal('not_connected') }).strict(),
  z.object({ status: z.literal('reconnect_required') }).strict(),
  z.object({ status: z.literal('temporarily_unavailable') }).strict(),
]);

export type GitLabCredentialSelector = z.infer<typeof GitLabCredentialSelectorSchema>;
export type GitLabCredentialBrokerResult = z.infer<typeof GitLabCredentialBrokerResultSchema>;

async function readBoundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('invalid_response');
  const contentType = response.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new Error('invalid_response');
  const contentLength = response.headers.get('Content-Length');
  if (
    contentLength &&
    (!/^[0-9]+$/.test(contentLength) ||
      Number(contentLength) > GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES)
  ) {
    throw new Error('invalid_response');
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) throw new Error('invalid_response');
      totalBytes += chunk.value.byteLength;
      if (totalBytes > GITLAB_CREDENTIAL_RESPONSE_MAX_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // The response remains rejected when cancellation itself fails.
        }
        throw new Error('invalid_response');
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
}

export async function fetchGitLabCredential(
  actor: GitLabCredentialActor,
  selector: GitLabCredentialSelector,
  purpose: 'runtime' | 'enrollment' = 'runtime',
  signal?: AbortSignal
): Promise<GitLabCredentialBrokerResult> {
  const parsedSelector = GitLabCredentialSelectorSchema.safeParse(selector);
  if (!parsedSelector.success) return { status: 'invalid_request' };
  if (!GIT_TOKEN_SERVICE_API_URL) return { status: 'temporarily_unavailable' };
  const path = '/internal/gitlab/credentials';
  const body = JSON.stringify(parsedSelector.data);

  let response: Response;
  let utsBearer: string | undefined;
  let unenrolledFallback = false;
  try {
    let sender = actor;
    if (purpose === 'runtime' && parsedSelector.data.credential === 'project-exact') {
      const bearer = await gitLabForgeBearer(
        actor,
        parsedSelector.data.integrationId,
        parsedSelector.data.projectId
      );
      if (bearer.kind === 'refused') return { status: 'reconnect_required' };
      if (bearer.kind === 'unavailable') return { status: 'temporarily_unavailable' };
      // An unenrolled connection keeps the caller as the sender and sends no UTS bearer, so the
      // call rides the Web STS caller token plus the Ed25519 web user assertion. The header lets
      // the receiver fence that fallback; an older receiver ignores it.
      if (bearer.kind === 'token') {
        sender = bearer.actor;
        utsBearer = bearer.token;
      } else {
        unenrolledFallback = true;
      }
    }
    const { headers } = await gitTokenServiceAuth(
      path,
      sender.userId,
      sender.organizationId,
      body,
      utsBearer,
      { unenrolledFallback }
    );
    response = await fetch(
      `${GIT_TOKEN_SERVICE_API_URL}${unenrolledFallback ? toUnenrolledGitTokenPath(path) : path}`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...headers,
          'Content-Type': 'application/json',
          // Older receivers omit the identity fields; ask for them so the caller can bind the
          // exact released credential.
          'x-kilo-include-credential-identity': '1',
        },
        body,
        redirect: 'error',
        signal:
          signal === undefined
            ? AbortSignal.timeout(GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS)
            : AbortSignal.any([AbortSignal.timeout(GITLAB_CREDENTIAL_REQUEST_TIMEOUT_MS), signal]),
      }
    );
  } catch {
    return { status: 'temporarily_unavailable' };
  }
  // A refused workflow token (revoked grant, wrong tenant, project or account) is final.
  if (utsBearer !== undefined && (response.status === 401 || response.status === 403)) {
    return { status: 'reconnect_required' };
  }
  // An older worker answers the prefixed fallback route with 404 before admitting or dispatching.
  if (!response.ok || response.redirected) return { status: 'temporarily_unavailable' };

  try {
    const parsedResult = GitLabCredentialBrokerResultSchema.safeParse(
      await readBoundedJson(response)
    );
    return parsedResult.success ? parsedResult.data : { status: 'temporarily_unavailable' };
  } catch {
    return { status: 'temporarily_unavailable' };
  }
}
