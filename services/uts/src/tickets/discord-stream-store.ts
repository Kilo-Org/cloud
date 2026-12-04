import { and, eq, gt, ne, sql } from 'drizzle-orm';
import { index, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { bytea } from '../db/column-types';
import type { UtsDb } from '../db/client';
import { uts } from '../db/schema';

const runs = uts.table('discord_run_streams', {
  runId: uuid('run_id').primaryKey(),
  reference: uuid().notNull().defaultRandom(),
  kiloSessionId: text('kilo_session_id').notNull(),
  payerId: text('payer_id').notNull(),
  payerOrg: uuid('payer_org'),
});
const streamTickets = uts.table('discord_run_stream_tickets', {
  ticketHash: bytea('ticket_hash').primaryKey(),
  runId: uuid('run_id').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
}, table => [index('discord_run_stream_ticket_run_idx').on(table.runId, table.expiresAt)]);

const LiveRun = z.object({ subject: z.string(), organization_id: z.uuid().nullable(), root_id: z.uuid(),
  deadline: z.string(), target: z.string() });

async function lockRun(tx: UtsDb, environment: string, runId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('bot_runtime:' || ${environment}::text || ':' || ${runId}::uuid::text, 0))`);
}

async function liveRun(tx: UtsDb, environment: string, runId: string) {
  const { rows: [row] } = await tx.execute(sql`SELECT subject, organization_id, root_id,
    deadline::text, target FROM uts.live_discord_stream_run(${environment}, ${runId}::uuid)`);
  return row ? LiveRun.parse(row) : null;
}

export async function registerDiscordStreamRun(tx: UtsDb, environment: string, input: {
  runId: string; kiloSessionId: string; subject: string; organizationId: string | null; payerId: string;
  payerOrganizationId: string | null; rootId: string; deadline: number;
}) {
  await lockRun(tx, environment, input.runId);
  const live = await liveRun(tx, environment, input.runId);
  if (!live || live.subject !== input.subject || live.organization_id !== (input.organizationId?.toLowerCase() ?? null) ||
      live.root_id !== input.rootId.toLowerCase() || live.subject !== input.payerId ||
      live.organization_id !== (input.payerOrganizationId?.toLowerCase() ?? null)) return null;
  const { rows: [deadline] } = await tx.execute<{ same: boolean }>(sql`SELECT ${live.deadline}::timestamptz = to_timestamp(${input.deadline}::double precision) AS same`);
  if (!deadline.same) return null;
  await tx.insert(runs).values({ runId: input.runId, kiloSessionId: input.kiloSessionId,
    payerId: input.payerId, payerOrg: input.payerOrganizationId }).onConflictDoNothing({ target: runs.runId });
  const [stored] = await tx.select({ reference: runs.reference }).from(runs).where(and(
    eq(runs.runId, input.runId), eq(runs.kiloSessionId, input.kiloSessionId), eq(runs.payerId, input.payerId),
    sql`${runs.payerOrg} IS NOT DISTINCT FROM ${input.payerOrganizationId}::uuid`
  ));
  return stored?.reference ?? null;
}

export async function readDiscordStreamLink(tx: UtsDb, environment: string, input: { reference: string } | { hash: Buffer; runId: string }) {
  const [target] = 'reference' in input
    ? await tx.select({ runId: runs.runId }).from(runs).where(eq(runs.reference, input.reference))
    : await tx.select({ runId: streamTickets.runId }).from(streamTickets).where(and(eq(streamTickets.ticketHash, input.hash),
      eq(streamTickets.runId, input.runId), gt(streamTickets.expiresAt, sql`clock_timestamp()`)));
  if (!target) return null;
  const live = await liveRun(tx, environment, target.runId);
  if (!live) return null;
  return { grantId: live.root_id, subject: live.subject, organizationId: live.organization_id,
    purpose: 'discord-bot', target: live.target };
}

export async function issueDiscordStreamTicket(tx: UtsDb, environment: string, reference: string, hash: Buffer, rootId: string) {
  const [target] = await tx.select({ runId: runs.runId }).from(runs).where(eq(runs.reference, reference));
  if (!target) return false;
  await lockRun(tx, environment, target.runId);
  const live = await liveRun(tx, environment, target.runId);
  if (!live || live.root_id !== rootId.toLowerCase()) return false;
  const inserted = await tx.execute(sql`INSERT INTO ${streamTickets} (ticket_hash, run_id, expires_at)
    SELECT ${hash}::bytea, ${target.runId}::uuid, least(${live.deadline}::timestamptz, clock_timestamp() + interval '60 seconds')
    FROM ${runs} WHERE ${runs.runId} = ${target.runId}::uuid AND ${runs.payerId} = ${live.subject}
      AND ${runs.payerOrg} IS NOT DISTINCT FROM ${live.organization_id}::uuid`);
  if (inserted.rowCount === 0) return false;
  await tx.delete(streamTickets).where(and(eq(streamTickets.runId, target.runId), ne(streamTickets.ticketHash, hash)));
  return true;
}

export async function redeemDiscordStreamTicket(tx: UtsDb, environment: string, hash: Buffer, runId: string, rootId: string) {
  await lockRun(tx, environment, runId);
  const live = await liveRun(tx, environment, runId);
  if (!live || live.root_id !== rootId.toLowerCase()) return null;
  const [stream] = await tx.select({ kiloSessionId: runs.kiloSessionId }).from(runs).where(and(eq(runs.runId, runId),
    eq(runs.payerId, live.subject), sql`${runs.payerOrg} IS NOT DISTINCT FROM ${live.organization_id}::uuid`));
  if (!stream) return null;
  const [ticket] = await tx.delete(streamTickets).where(and(eq(streamTickets.ticketHash, hash),
    eq(streamTickets.runId, runId), gt(streamTickets.expiresAt, sql`clock_timestamp()`))).returning({ runId: streamTickets.runId });
  return ticket ? { runId: ticket.runId, kiloSessionId: stream.kiloSessionId,
    subject: live.subject, organizationId: live.organization_id } : null;
}
