import { and, eq, gt, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import type { UtsDb } from '../db/client';
import { discordRunStreams as runs, discordRunStreamTickets as streamTickets } from '../db/schema';
import { liveBotRuntimeLease, lockBotRuntime } from '../exchange/bot-runtime-authority';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockSelectedOrgAuthority } from '../subjects/selected-sso';

function liveTicket() {
  return and(
    isNull(streamTickets.consumedAt),
    isNull(streamTickets.supersededAt),
    gt(streamTickets.expiresAt, sql`clock_timestamp()`)
  );
}

async function liveRun(
  tx: UtsDb,
  environment: string,
  runId: string,
  authority: OrgAuthorityAnswer | null
) {
  const row = await liveBotRuntimeLease(tx, environment, runId, authority);
  return row?.purpose === 'discord-bot' ? row : null;
}

export async function registerDiscordStreamRun(
  tx: UtsDb,
  environment: string,
  input: {
    runId: string;
    kiloSessionId: string;
    subject: string;
    organizationId: string | null;
    payerId: string;
    payerOrganizationId: string | null;
    rootId: string;
    deadline: number;
  },
  authority: OrgAuthorityAnswer | null
) {
  await lockBotRuntime(tx, environment, input.runId);
  const live = await liveRun(tx, environment, input.runId, authority);
  if (
    !live ||
    live.subject !== input.subject ||
    live.organizationId !== (input.organizationId?.toLowerCase() ?? null) ||
    live.grantId !== input.rootId.toLowerCase() ||
    live.subject !== input.payerId ||
    live.organizationId !== (input.payerOrganizationId?.toLowerCase() ?? null)
  )
    return null;
  const {
    rows: [deadline],
  } = await tx.execute<{ same: boolean }>(
    sql`SELECT ${live.deadline}::timestamptz = to_timestamp(${input.deadline}::double precision) AS same`
  );
  if (!deadline.same) return null;
  await lockSelectedOrgAuthority(tx, live.subject, authority);
  const inserted = await tx
    .insert(runs)
    .values({
      runId: input.runId,
      kiloSessionId: input.kiloSessionId,
      payerId: input.payerId,
      payerOrg: input.payerOrganizationId,
    })
    .onConflictDoNothing({ target: runs.runId })
    .returning({ runId: runs.runId });
  if (inserted.length !== 0) {
    await writeSessionAudit(tx, {
      environment,
      type: 'ai.kilo.uts.discord_stream.registered',
      activity: 1,
      accountId: live.subject,
      system: true,
      attributes: {
        purpose: 'discord-stream',
        runId: input.runId,
        grantId: live.grantId,
        org: live.organizationId,
      },
    });
  }
  const [stored] = await tx
    .select({ reference: runs.reference })
    .from(runs)
    .where(
      and(
        eq(runs.runId, input.runId),
        eq(runs.kiloSessionId, input.kiloSessionId),
        eq(runs.payerId, input.payerId),
        sql`${runs.payerOrg} IS NOT DISTINCT FROM ${input.payerOrganizationId}::uuid`
      )
    );
  return stored?.reference ?? null;
}

export async function readDiscordStreamLink(
  tx: UtsDb,
  environment: string,
  input: { reference: string } | { hash: Buffer; runId: string },
  authority: OrgAuthorityAnswer | null
) {
  const [target] =
    'reference' in input
      ? await tx.select({ runId: runs.runId }).from(runs).where(eq(runs.reference, input.reference))
      : await tx
          .select({ runId: streamTickets.runId })
          .from(streamTickets)
          .where(
            and(
              eq(streamTickets.ticketHash, input.hash),
              eq(streamTickets.runId, input.runId),
              liveTicket()
            )
          );
  if (!target) return null;
  const live = await liveRun(tx, environment, target.runId, authority);
  if (!live) return null;
  await lockSelectedOrgAuthority(tx, live.subject, authority);
  return {
    grantId: live.grantId,
    subject: live.subject,
    organizationId: live.organizationId,
    purpose: 'discord-bot',
    target: live.target,
  };
}

export async function issueDiscordStreamTicket(
  tx: UtsDb,
  environment: string,
  reference: string,
  hash: Buffer,
  rootId: string,
  authority: OrgAuthorityAnswer | null
) {
  const [target] = await tx
    .select({ runId: runs.runId })
    .from(runs)
    .where(eq(runs.reference, reference));
  if (!target) return false;
  await lockBotRuntime(tx, environment, target.runId);
  const live = await liveRun(tx, environment, target.runId, authority);
  if (!live || live.grantId !== rootId.toLowerCase()) return false;
  await lockSelectedOrgAuthority(tx, live.subject, authority);
  const inserted =
    await tx.execute(sql`INSERT INTO ${streamTickets} (ticket_hash, run_id, expires_at)
    SELECT ${hash}::bytea, ${target.runId}::uuid, least(${live.deadline}::timestamptz, clock_timestamp() + interval '60 seconds')
    FROM ${runs} WHERE ${runs.runId} = ${target.runId}::uuid AND ${runs.payerId} = ${live.subject}
      AND ${runs.payerOrg} IS NOT DISTINCT FROM ${live.organizationId}::uuid`);
  if (inserted.rowCount === 0) return false;
  const olderTickets = and(
    eq(streamTickets.runId, target.runId),
    ne(streamTickets.ticketHash, hash)
  );
  await tx
    .delete(streamTickets)
    .where(
      and(
        olderTickets,
        or(
          isNotNull(streamTickets.consumedAt),
          isNotNull(streamTickets.supersededAt),
          lte(streamTickets.expiresAt, sql`clock_timestamp()`)
        )
      )
    );
  const superseded = await tx
    .update(streamTickets)
    .set({ supersededAt: sql`now()` })
    .where(and(olderTickets, liveTicket()));
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.ticket.issued',
    activity: 1,
    accountId: live.subject,
    system: true,
    attributes: {
      ticketRef: hash.toString('base64url').slice(0, 8),
      purpose: 'discord-stream',
      runId: target.runId,
      grantId: live.grantId,
      org: live.organizationId,
      superseded: superseded.rowCount ?? 0,
    },
  });
  return true;
}

export async function redeemDiscordStreamTicket(
  tx: UtsDb,
  environment: string,
  hash: Buffer,
  runId: string,
  rootId: string,
  authority: OrgAuthorityAnswer | null
) {
  await lockBotRuntime(tx, environment, runId);
  const live = await liveRun(tx, environment, runId, authority);
  if (!live || live.grantId !== rootId.toLowerCase()) return null;
  await lockSelectedOrgAuthority(tx, live.subject, authority);
  const [stream] = await tx
    .select({ kiloSessionId: runs.kiloSessionId })
    .from(runs)
    .where(
      and(
        eq(runs.runId, runId),
        eq(runs.payerId, live.subject),
        sql`${runs.payerOrg} IS NOT DISTINCT FROM ${live.organizationId}::uuid`
      )
    );
  if (!stream) return null;
  const [ticket] = await tx
    .update(streamTickets)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(streamTickets.ticketHash, hash), eq(streamTickets.runId, runId), liveTicket()))
    .returning({ runId: streamTickets.runId });
  if (!ticket) return null;
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.ticket.redeemed',
    activity: 2,
    accountId: live.subject,
    system: true,
    attributes: {
      ticketRef: hash.toString('base64url').slice(0, 8),
      purpose: 'discord-stream',
      runId: ticket.runId,
      grantId: live.grantId,
      org: live.organizationId,
    },
  });
  return {
    runId: ticket.runId,
    kiloSessionId: stream.kiloSessionId,
    subject: live.subject,
    organizationId: live.organizationId,
  };
}
