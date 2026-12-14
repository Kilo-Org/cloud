import {
  BotRuntimeLinkSchema,
  DISCORD_RUN_STREAM_PATHS,
  discordStreamRedemption,
  discordStreamReference,
  discordStreamRegistration,
  discordStreamTarget,
} from '@kilocode/uts-contracts';
import { byteaParameter } from '../bff/session-queries';
import { type UtsDb, withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import type { ValidateBotRuntimeLink } from '../exchange/bot-runtime';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import { botRunBinding, discordRunIdOf } from '../sso-authority/prefetch';
import {
  resolveOrgAuthorityOrNull,
  type AuthorityPorts,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { randomCredential, sha256 } from '../token/credentials';
import {
  issueDiscordStreamTicket,
  readDiscordStreamLink,
  redeemDiscordStreamTicket,
  registerDiscordStreamRun,
} from './discord-stream-store';

/**
 * The run's own organization authority, read before the transaction that settles it: the run row
 * names the work grant whose owner and organization the answer covers. A run that no longer has a
 * grant answers null, and the store then finds no live lease.
 */
async function runAuthority(
  connection: string,
  ctx: WaitUntil,
  ports: AuthorityPorts,
  runIdOf: (db: UtsDb) => Promise<string | null>
): Promise<OrgAuthorityAnswer | null> {
  const binding = await withIdentityStore(connection, ctx, store =>
    store.drizzle(async db => {
      const runId = await runIdOf(db);
      return runId === null ? null : await botRunBinding(db, runId);
    })
  );
  return binding === null
    ? null
    : await resolveOrgAuthorityOrNull(ports, binding.accountId, binding.orgId);
}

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
  const expectedCaller = path === '/internal/discord-stream/issue' ? 'web' : 'cloud-agent-next';
  if (caller.status !== 'verified' || caller.workload !== expectedCaller)
    return oauthError('invalid_client', 401);
  const environment = config.environment;
  const invalid = () => oauthError('invalid_grant', 403);
  try {
    const data: unknown = await readBoundedJson(request, 8192);
    switch (path) {
      case '/internal/discord-stream/register': {
        const input = discordStreamRegistration.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const authority = await runAuthority(connection, ctx, ports, async () => input.data.runId);
        const reference = await withIdentityStore(connection, ctx, store =>
          store.transaction(tx => registerDiscordStreamRun(tx, environment, input.data, authority))
        );
        return reference ? jsonResponse({ reference }, 200) : invalid();
      }
      case '/internal/discord-stream/issue': {
        const input = discordStreamReference.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const { reference } = input.data;
        const authority = await runAuthority(connection, ctx, ports, db =>
          discordRunIdOf(db, { reference })
        );
        const link = await withIdentityStore(connection, ctx, store =>
          store.transaction(tx => readDiscordStreamLink(tx, environment, { reference }, authority))
        );
        if (!link) return invalid();
        const valid = await validateLink(BotRuntimeLinkSchema.parse(link));
        if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
        const ticket = `ds1.${randomCredential()}`;
        const hash = byteaParameter(await sha256(ticket));
        const accepted = await withIdentityStore(connection, ctx, store =>
          store.transaction(tx =>
            issueDiscordStreamTicket(tx, environment, reference, hash, link.grantId, authority)
          )
        );
        return accepted ? jsonResponse({ ticket }, 200) : invalid();
      }
      case '/internal/discord-stream/redeem': {
        const input = discordStreamRedemption.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const { ticket, runId } = input.data;
        const hash = byteaParameter(await sha256(ticket));
        // A ticket no run holds refuses here, before any authority read or second
        // transaction: garbage public tickets cost one bounded lookup, nothing more.
        const knownRun = await withIdentityStore(connection, ctx, store =>
          store.drizzle(db => discordRunIdOf(db, { ticketHash: hash, runId }))
        );
        if (knownRun === null) return invalid();
        const authority = await runAuthority(connection, ctx, ports, db =>
          discordRunIdOf(db, { ticketHash: hash, runId })
        );
        const link = await withIdentityStore(connection, ctx, store =>
          store.transaction(tx =>
            readDiscordStreamLink(tx, environment, { hash, runId }, authority)
          )
        );
        if (!link) return invalid();
        const valid = await validateLink(BotRuntimeLinkSchema.parse(link));
        if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
        const row = await withIdentityStore(connection, ctx, store =>
          store.transaction(tx =>
            redeemDiscordStreamTicket(tx, environment, hash, runId, link.grantId, authority)
          )
        );
        return row ? jsonResponse(discordStreamTarget.parse(row), 200) : invalid();
      }
    }
  } catch (error) {
    return failureResponse(error, 'discord_stream');
  }
}
