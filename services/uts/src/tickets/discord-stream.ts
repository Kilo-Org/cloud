import {
  BotRuntimeLinkSchema,
  DISCORD_RUN_STREAM_PATHS,
  DISCORD_RUN_STREAM_TICKET_PREFIX,
  DISCORD_RUN_STREAM_WORKLOADS,
  discordStreamRedemption,
  discordStreamReference,
  discordStreamRegistration,
  discordStreamTarget,
} from '@kilocode/uts-contracts';
import { byteaParameter } from '../bff/session-queries';
import { createIdentityStoreSession, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import type { ValidateBotRuntimeLink } from '../exchange/bot-runtime';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import { botRunBinding, readDiscordStreamTarget } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  ssoAuthorityForConnection,
  type AuthorityPorts,
} from '../sso-authority/ports';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { randomCredential, sha256 } from '../token/credentials';
import {
  issueDiscordStreamTicket,
  redeemDiscordStreamTicket,
  registerDiscordStreamRun,
  verifyDiscordStreamTarget,
} from './discord-stream-store';

export async function handleDiscordStream(
  request: Request,
  path: keyof typeof DISCORD_RUN_STREAM_PATHS,
  config: UtsConfig,
  connection: string,
  ctx: WaitUntil,
  verify: ServiceTokenVerifier,
  validateLink: ValidateBotRuntimeLink,
  ports: AuthorityPorts
): Promise<Response> {
  if (request.method !== 'POST') return oauthError('invalid_request', 405);
  const caller = await verify(request.headers.get('Authorization'), DISCORD_RUN_STREAM_PATHS[path]);
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  if (caller.status !== 'verified' || caller.workload !== DISCORD_RUN_STREAM_WORKLOADS[path])
    return oauthError('invalid_client', 401);
  const environment = config.environment;
  const invalid = () => oauthError('invalid_grant', 403);
  const session = createIdentityStoreSession(connection, ctx);
  try {
    const data: unknown = await readBoundedJson(request, 8192);
    return await session.scope(async () => {
      switch (path) {
        case '/internal/discord-stream/register': {
          const input = discordStreamRegistration.safeParse(data);
          if (!input.success) return oauthError('invalid_request', 400);
          const binding = await session.access(store =>
            store.drizzle(db => botRunBinding(db, input.data.runId))
          );
          if (binding === null) return invalid();
          session.release();
          const connectionId = binding.ssoConnectionId ?? null;
          const [authority, sessionSso] = await Promise.all([
            resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId),
            connectionId === null
              ? Promise.resolve(null)
              : ssoAuthorityForConnection(ports.sso, connectionId),
          ]);
          const reference = await session.access(store =>
            store.transaction(tx =>
              registerDiscordStreamRun(tx, environment, input.data, authority, sessionSso)
            )
          );
          return reference ? jsonResponse({ reference }, 200) : invalid();
        }
        case '/internal/discord-stream/issue': {
          const input = discordStreamReference.safeParse(data);
          if (!input.success) return oauthError('invalid_request', 400);
          const { reference } = input.data;
          const target = await session.access(store =>
            store.drizzle(db => readDiscordStreamTarget(db, environment, { reference }))
          );
          if (target === null) return invalid();
          session.release();
          const connectionId = target.ssoConnectionId ?? null;
          const [authority, sessionSso] = await Promise.all([
            resolveOrgAuthorityOrNull(ports, target.subject, target.organizationId),
            connectionId === null
              ? Promise.resolve(null)
              : ssoAuthorityForConnection(ports.sso, connectionId),
          ]);
          const link = verifyDiscordStreamTarget(target, authority, sessionSso);
          if (!link) return invalid();
          const valid = await validateLink(BotRuntimeLinkSchema.parse(link));
          if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
          const ticket = `${DISCORD_RUN_STREAM_TICKET_PREFIX}${randomCredential()}`;
          const hash = byteaParameter(await sha256(ticket));
          const accepted = await session.access(store =>
            store.transaction(tx =>
              issueDiscordStreamTicket(
                tx,
                environment,
                reference,
                hash,
                link.grantId,
                authority,
                sessionSso,
                {
                  runId: target.runId,
                  payerId: target.payerId,
                  payerOrg: target.payerOrg,
                }
              )
            )
          );
          return accepted ? jsonResponse({ ticket }, 200) : invalid();
        }
        case '/internal/discord-stream/redeem': {
          const input = discordStreamRedemption.safeParse(data);
          if (!input.success) return oauthError('invalid_request', 400);
          const { ticket, runId } = input.data;
          const hash = byteaParameter(await sha256(ticket));
          const target = await session.access(store =>
            store.drizzle(db =>
              readDiscordStreamTarget(db, environment, { ticketHash: hash, runId })
            )
          );
          if (target === null) return invalid();
          session.release();
          const connectionId = target.ssoConnectionId ?? null;
          const [authority, sessionSso] = await Promise.all([
            resolveOrgAuthorityOrNull(ports, target.subject, target.organizationId),
            connectionId === null
              ? Promise.resolve(null)
              : ssoAuthorityForConnection(ports.sso, connectionId),
          ]);
          const link = verifyDiscordStreamTarget(target, authority, sessionSso);
          if (!link) return invalid();
          const valid = await validateLink(BotRuntimeLinkSchema.parse(link));
          if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
          const row = await session.access(store =>
            store.transaction(tx =>
              redeemDiscordStreamTicket(
                tx,
                environment,
                hash,
                target.runId,
                link.grantId,
                authority,
                sessionSso
              )
            )
          );
          return row ? jsonResponse(discordStreamTarget.parse(row), 200) : invalid();
        }
      }
    });
  } catch (error) {
    return failureResponse(error, 'discord_stream');
  }
}
