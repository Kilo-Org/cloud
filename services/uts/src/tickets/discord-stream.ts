import {
  BotRuntimeLinkSchema,
  DISCORD_RUN_STREAM_PATHS,
  discordStreamRedemption,
  discordStreamReference,
  discordStreamRegistration,
  discordStreamTarget,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import type { ValidateBotRuntimeLink } from '../exchange/bot-runtime';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { randomCredential, sha256 } from '../token/credentials';

const Result = z.object({ accepted: z.boolean() });
const Registration = z.object({ reference: z.uuid().nullable() });

export async function handleDiscordStream(
  request: Request,
  path: keyof typeof DISCORD_RUN_STREAM_PATHS,
  config: UtsConfig,
  connection: string,
  ctx: WaitUntil,
  verify: ServiceTokenVerifier,
  validateLink: ValidateBotRuntimeLink
): Promise<Response> {
  if (request.method !== 'POST') return oauthError('invalid_request', 405);
  const caller = await verify(request.headers.get('Authorization'), DISCORD_RUN_STREAM_PATHS[path]);
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  const expectedCaller = path === '/internal/discord-stream/issue' ? 'web' : 'cloud-agent-next';
  if (caller.status !== 'verified' || caller.workload !== expectedCaller)
    return oauthError('invalid_client', 401);
  const environment = config.environment;
  const invalid = () => oauthError('invalid_grant', 403);
  function statement<T extends z.ZodType>(text: string, values: readonly unknown[], schema: T) {
    return withIdentityStore(connection, ctx, store => store.maybeOne({ text, values }, schema));
  }
  function readLink(reference: string | null, hash: Uint8Array | null, runId: string | null) {
    return statement(
      'SELECT * FROM uts.read_discord_stream_link($1,$2,$3,$4)',
      [environment, reference, hash, runId],
      BotRuntimeLinkSchema
    );
  }
  try {
    const body = await readBoundedText(request.body, 8192);
    let data: unknown;
    try {
      data = body === null ? null : JSON.parse(body);
    } catch {
      return oauthError('invalid_request', 400);
    }
    switch (path) {
      case '/internal/discord-stream/register': {
        const input = discordStreamRegistration.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const {
          runId,
          kiloSessionId,
          subject,
          organizationId,
          payerId,
          payerOrganizationId,
          rootId,
          deadline,
        } = input.data;
        const row = await statement(
          'SELECT uts.register_discord_stream_run($1,$2,$3,$4,$5,$6,$7,$8,$9) AS reference',
          [
            environment,
            runId,
            kiloSessionId,
            subject,
            organizationId,
            payerId,
            payerOrganizationId,
            rootId,
            new Date(deadline * 1000),
          ],
          Registration
        );
        return row?.reference ? jsonResponse({ reference: row.reference }, 200) : invalid();
      }
      case '/internal/discord-stream/issue': {
        const input = discordStreamReference.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const link = await readLink(input.data.reference, null, null);
        if (!link) return invalid();
        const valid = await validateLink(link);
        if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
        const ticket = `ds1.${randomCredential()}`;
        const row = await statement(
          'SELECT uts.issue_discord_stream_ticket($1,$2,$3,$4) AS accepted',
          [environment, input.data.reference, await sha256(ticket), link.grantId],
          Result
        );
        return row?.accepted ? jsonResponse({ ticket }, 200) : invalid();
      }
      case '/internal/discord-stream/redeem': {
        const input = discordStreamRedemption.safeParse(data);
        if (!input.success) return oauthError('invalid_request', 400);
        const { ticket, runId } = input.data;
        const hash = await sha256(ticket);
        const link = await readLink(null, hash, runId);
        if (!link) return invalid();
        const valid = await validateLink(link);
        if (valid !== 'valid') return valid === 'invalid' ? invalid() : temporarilyUnavailable();
        const row = await statement(
          'SELECT * FROM uts.redeem_discord_stream_ticket($1,$2,$3,$4)',
          [environment, hash, runId, link.grantId],
          discordStreamTarget
        );
        return row ? jsonResponse(row, 200) : invalid();
      }
    }
  } catch (error) {
    return failureResponse(error, 'discord_stream');
  }
}
