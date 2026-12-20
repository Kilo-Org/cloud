import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { writeSessionAudit } from '../bff/session-audit';
import type { UtsDb } from '../db/client';
import {
  accounts,
  discordRunStreams as runs,
  discordRunStreamTickets as streamTickets,
  workSources,
} from '../db/schema';
import {
  botRuntimeGrantTable,
  botRuntimeLeaseColumns,
  botRuntimeLeasePredicates,
  botRuntimeLeaseTable,
  botRuntimePepperTable,
  liveBotRuntimeLease,
  lockBotRuntime,
  verifyBotRuntimeLease,
} from '../exchange/bot-runtime-authority';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';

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
  const row = await liveBotRuntimeLease(tx, environment, runId, authority, 'discord-bot');
  return row?.purpose === 'discord-bot' ? row : null;
}

async function selectStreamLease(
  tx: UtsDb,
  environment: string,
  input: { reference: string } | { hash: Buffer; runId: string }
) {
  const predicates = botRuntimeLeasePredicates(tx, environment, 'discord-bot');
  if ('reference' in input) {
    const [row] = await tx
      .select({ ...botRuntimeLeaseColumns, runId: runs.runId })
      .from(runs)
      .innerJoin(botRuntimeLeaseTable, eq(botRuntimeLeaseTable.id, runs.runId))
      .innerJoin(
        botRuntimePepperTable,
        and(
          eq(botRuntimePepperTable.environment, environment),
          eq(botRuntimePepperTable.generation, botRuntimeLeaseTable.pepperGeneration)
        )
      )
      .innerJoin(
        botRuntimeGrantTable,
        eq(botRuntimeGrantTable.id, botRuntimeLeaseTable.workGrantId)
      )
      .innerJoin(workSources, eq(workSources.grantId, botRuntimeGrantTable.id))
      .innerJoin(accounts, eq(accounts.id, botRuntimeGrantTable.accountId))
      .where(and(eq(runs.reference, input.reference), ...predicates))
      .for('share', {
        of: [botRuntimeLeaseTable, botRuntimePepperTable, botRuntimeGrantTable],
      });
    return row;
  }
  const [row] = await tx
    .select({ ...botRuntimeLeaseColumns, runId: streamTickets.runId })
    .from(streamTickets)
    .innerJoin(botRuntimeLeaseTable, eq(botRuntimeLeaseTable.id, streamTickets.runId))
    .innerJoin(
      botRuntimePepperTable,
      and(
        eq(botRuntimePepperTable.environment, environment),
        eq(botRuntimePepperTable.generation, botRuntimeLeaseTable.pepperGeneration)
      )
    )
    .innerJoin(botRuntimeGrantTable, eq(botRuntimeGrantTable.id, botRuntimeLeaseTable.workGrantId))
    .innerJoin(workSources, eq(workSources.grantId, botRuntimeGrantTable.id))
    .innerJoin(accounts, eq(accounts.id, botRuntimeGrantTable.accountId))
    .where(
      and(
        eq(streamTickets.ticketHash, input.hash),
        eq(streamTickets.runId, input.runId),
        liveTicket(),
        ...predicates
      )
    )
    .for('share', {
      of: [botRuntimeLeaseTable, botRuntimePepperTable, botRuntimeGrantTable],
    });
  return row;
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
    rows: [stored],
  } = await tx.execute<{ reference: string; inserted: boolean }>(sql`
    WITH deadline_ok AS (
      SELECT ${live.deadline}::timestamptz = to_timestamp(${input.deadline}::double precision) AS same
    ), inserted AS (
      INSERT INTO ${runs} (run_id, kilo_session_id, payer_id, payer_org)
      SELECT ${input.runId}::uuid, ${input.kiloSessionId}, ${input.payerId}, ${input.payerOrganizationId}::uuid
      FROM deadline_ok
      WHERE deadline_ok.same
      ON CONFLICT (run_id) DO NOTHING
      RETURNING reference
    )
    SELECT inserted.reference AS reference, true AS inserted FROM inserted
    UNION ALL
    SELECT r.reference AS reference, false AS inserted
    FROM ${runs} AS r
    CROSS JOIN deadline_ok
    WHERE deadline_ok.same
      AND NOT EXISTS (SELECT 1 FROM inserted)
      AND r.run_id = ${input.runId}::uuid
      AND r.kilo_session_id = ${input.kiloSessionId}
      AND r.payer_id = ${input.payerId}
      AND r.payer_org IS NOT DISTINCT FROM ${input.payerOrganizationId}::uuid
    LIMIT 1
  `);
  if (stored?.inserted) {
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
  return stored?.reference ?? null;
}

export async function readDiscordStreamLink(
  tx: UtsDb,
  environment: string,
  input: { reference: string } | { hash: Buffer; runId: string },
  authority: OrgAuthorityAnswer | null
) {
  const row = await selectStreamLease(tx, environment, input);
  if (row === undefined) return null;
  const live = await verifyBotRuntimeLease(tx, authority, row, 'discord-bot');
  if (live === null) return null;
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
  const {
    rows: [target],
  } = await tx.execute<{ runId: string; payerId: string; payerOrg: string | null }>(sql`
    WITH target AS (
      SELECT run_id, payer_id, payer_org
      FROM ${runs}
      WHERE reference = ${reference}
    ), locked AS (
      SELECT pg_advisory_xact_lock(
        hashtextextended('bot_runtime:' || ${environment} || ':' || target.run_id::uuid::text, 0)
      )
      FROM target
    )
    SELECT target.run_id AS "runId", target.payer_id AS "payerId", target.payer_org AS "payerOrg"
    FROM target
    CROSS JOIN locked
  `);
  if (!target) return false;
  const live = await liveRun(tx, environment, target.runId, authority);
  if (
    !live ||
    live.grantId !== rootId.toLowerCase() ||
    live.subject !== target.payerId ||
    (live.organizationId?.toLowerCase() ?? null) !== (target.payerOrg?.toLowerCase() ?? null)
  )
    return false;
  const {
    rows: [result],
  } = await tx.execute<{ issued: boolean; superseded: number }>(sql`
    WITH timing AS (
      SELECT clock_timestamp() AS at
    ), issued AS (
      INSERT INTO ${streamTickets} (ticket_hash, run_id, expires_at)
      SELECT ${hash}::bytea, ${target.runId}::uuid, least(${live.deadline}::timestamptz, timing.at + interval '60 seconds')
      FROM ${runs}
      CROSS JOIN timing
      WHERE run_id = ${target.runId}::uuid
        AND payer_id = ${live.subject}
        AND payer_org IS NOT DISTINCT FROM ${live.organizationId}::uuid
      RETURNING ticket_hash
    ), deleted AS (
      DELETE FROM ${streamTickets} AS existing
      USING timing
      WHERE existing.run_id = ${target.runId}::uuid
        AND existing.ticket_hash <> ${hash}::bytea
        AND EXISTS (SELECT 1 FROM issued)
        AND (
          existing.consumed_at IS NOT NULL
          OR existing.superseded_at IS NOT NULL
          OR existing.expires_at <= timing.at
        )
      RETURNING 1
    ), superseded AS (
      UPDATE ${streamTickets} AS existing
      SET superseded_at = timing.at
      FROM timing
      WHERE existing.run_id = ${target.runId}::uuid
        AND existing.ticket_hash <> ${hash}::bytea
        AND EXISTS (SELECT 1 FROM issued)
        AND existing.consumed_at IS NULL
        AND existing.superseded_at IS NULL
        AND existing.expires_at > timing.at
      RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM issued) AS issued,
      (SELECT count(*)::int FROM superseded) AS superseded
  `);
  if (!result?.issued) return false;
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
      superseded: result.superseded ?? 0,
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
  const {
    rows: [ticket],
  } = await tx.execute<{ runId: string; kiloSessionId: string }>(sql`
    UPDATE ${streamTickets} AS ticket
    SET consumed_at = now()
    FROM ${runs} AS stream
    WHERE ticket.ticket_hash = ${hash}::bytea
      AND ticket.run_id = ${runId}::uuid
      AND ticket.consumed_at IS NULL
      AND ticket.superseded_at IS NULL
      AND ticket.expires_at > clock_timestamp()
      AND stream.run_id = ${runId}::uuid
      AND stream.payer_id = ${live.subject}
      AND stream.payer_org IS NOT DISTINCT FROM ${live.organizationId}::uuid
    RETURNING stream.run_id AS "runId", stream.kilo_session_id AS "kiloSessionId"
  `);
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
    kiloSessionId: ticket.kiloSessionId,
    subject: live.subject,
    organizationId: live.organizationId,
  };
}
