import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CloudAgentQueueReportSchema } from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  CloudAgentSafeFailureSchema,
  WORKSPACE_FAILURE_SUBTYPES,
  type WorkspaceFailureSubtype,
} from '@kilocode/worker-utils/cloud-agent-failure';
import {
  CONTROL_LOG_MAX_BATCH_RECORDS,
  controlDiagnosticFieldsSchema,
  runtimeDiagnosticRecordSchema,
  controlLogBatchSchema,
  createControlDiagnosticRecord,
} from '../shared/control-diagnostics.js';
import {
  buildControlPlaneMessageReport,
  projectSettledMessageFailure,
} from '../control-plane/session/reports.js';
import type { SessionMessage } from '../control-plane/session/messages.js';

/**
 * The workspace failure subtypes as released before this change, frozen here on
 * purpose. The old-reader schemas below are the real updated schemas with only
 * this enum replaced, so this file pins the compatibility contract: a reader of
 * the previous release must keep accepting every legacy value and must reject
 * the new one, while this release accepts both and never emits the new value on
 * the public projection.
 */
const FROZEN_LEGACY_WORKSPACE_FAILURE_SUBTYPES = [
  'git_clone_timeout',
  'git_checkout_timeout',
  'git_authentication_failed',
  'git_rate_limited',
  'git_network_failed',
  'git_pack_corrupt',
  'git_checkout_conflict',
  'git_branch_missing',
  'base_branch_changed',
  'base_branch_missing',
  'base_branch_stale',
  'sandbox_storage_full',
  'kilo_import_timeout',
  'kilo_import_failed',
  'setup_command_timeout',
  'setup_command_failed',
  'workspace_snapshot_start_failed',
  'environment_snapshot_required',
  'workspace_setup_unknown',
] as const;

const FrozenLegacySubtypeSchema = z.enum(FROZEN_LEGACY_WORKSPACE_FAILURE_SUBTYPES);

/** The current enum is the frozen one plus exactly the reviewed subtypes. */
const REVIEWED_SUBTYPES = [
  'commit_read_timeout',
  'git_ip_allow_list_blocked',
  'git_remote_server_error',
] as const;

const FrozenLegacyRunSchema = CloudAgentQueueReportSchema.shape.run.safeExtend({
  workspaceFailureSubtype: FrozenLegacySubtypeSchema.optional(),
});
const FrozenLegacyQueueReportSchema = CloudAgentQueueReportSchema.safeExtend({
  run: FrozenLegacyRunSchema,
});

const FrozenLegacyDiagnosticFieldsSchema = controlDiagnosticFieldsSchema.safeExtend({
  subtype: FrozenLegacySubtypeSchema.optional(),
});
const FrozenLegacyDiagnosticRecordSchema = runtimeDiagnosticRecordSchema.safeExtend({
  fields: FrozenLegacyDiagnosticFieldsSchema,
});
const FrozenLegacyControlLogBatchSchema = controlLogBatchSchema.safeExtend({
  records: z.array(FrozenLegacyDiagnosticRecordSchema).min(1).max(CONTROL_LOG_MAX_BATCH_RECORDS),
});

const FrozenLegacySafeFailureSchema = CloudAgentSafeFailureSchema.safeExtend({
  subtype: FrozenLegacySubtypeSchema.optional(),
});
const FrozenLegacyCallbackFailureSchema = z.preprocess(failure => {
  const parsed = FrozenLegacySafeFailureSchema.safeParse(failure);
  return parsed.success ? parsed.data : undefined;
}, FrozenLegacySafeFailureSchema.optional());

const now = Date.parse('2026-12-02T09:00:00.000Z');

function failedMessage(): SessionMessage {
  return {
    messageId: 'message-1',
    intent: {
      messageId: 'message-1',
      turn: { type: 'prompt', prompt: 'Example prompt' },
      agent: { mode: 'code' },
    } as SessionMessage['intent'],
    state: 'failed',
    createdAt: now - 1,
    acceptedAt: null,
    settledAt: now,
    reason: 'workspace_setup_failed',
  };
}

function diagnosticBatch(subtype: string) {
  const record = createControlDiagnosticRecord(
    'wrapper.lifecycle',
    { phase: 'prepare_failed', preparationStep: 'clone', subtype },
    now
  );
  if (record === undefined) throw new Error(`fixture record was dropped for ${subtype}`);
  return { version: 1 as const, sequence: 1, droppedRecords: 0, records: [record] };
}

function queueReport(subtype: WorkspaceFailureSubtype) {
  const report = buildControlPlaneMessageReport({
    cloudAgentSessionId: 'workspace-test',
    message: failedMessage(),
    facts: { workspaceSubtype: subtype },
  });
  if (report === undefined) throw new Error(`fixture report was dropped for ${subtype}`);
  return report;
}

describe('commit-read subtype legacy reader compatibility', () => {
  it('freezes the released subtype enum as the current enum minus the reviewed subtypes', () => {
    expect(FROZEN_LEGACY_WORKSPACE_FAILURE_SUBTYPES).toEqual(
      WORKSPACE_FAILURE_SUBTYPES.filter(
        subtype => !REVIEWED_SUBTYPES.includes(subtype as (typeof REVIEWED_SUBTYPES)[number])
      )
    );
  });

  it.each(['workspace_setup_unknown', 'git_clone_timeout'] as const)(
    'keeps %s accepted by both the old and the updated strict readers',
    legacySubtype => {
      const report = queueReport(legacySubtype);
      expect(FrozenLegacyQueueReportSchema.safeParse(report).success).toBe(true);
      expect(CloudAgentQueueReportSchema.safeParse(report).success).toBe(true);

      const batch = diagnosticBatch(legacySubtype);
      expect(FrozenLegacyControlLogBatchSchema.safeParse(batch).success).toBe(true);
      expect(controlLogBatchSchema.safeParse(batch).success).toBe(true);
    }
  );

  it.each(REVIEWED_SUBTYPES)(
    'rejects the reviewed subtype %s on the frozen old readers and accepts it on the updated ones',
    subtype => {
      const report = queueReport(subtype);
      expect(FrozenLegacyQueueReportSchema.safeParse(report).success).toBe(false);
      expect(CloudAgentQueueReportSchema.safeParse(report).success).toBe(true);
      expect(CloudAgentQueueReportSchema.parse(report).run.workspaceFailureSubtype).toBe(subtype);

      const batch = diagnosticBatch(subtype);
      expect(FrozenLegacyControlLogBatchSchema.safeParse(batch).success).toBe(false);
      expect(controlLogBatchSchema.safeParse(batch).success).toBe(true);
    }
  );

  it.each([
    ['commit_read_timeout', 'workspace_setup_unknown', 'Reading the repository commit timed out'],
    ['git_ip_allow_list_blocked', 'git_authentication_failed', 'IP allow list'],
    ['git_remote_server_error', 'git_network_failed', 'Repository server error'],
  ] as const)(
    'projects the reviewed subtype %s to a public failure an old reader still accepts',
    (subtype, publicSubtype, message) => {
      const projected = projectSettledMessageFailure(failedMessage(), {
        workspaceSubtype: subtype,
      });
      if (projected === undefined) throw new Error('missing projection');

      // The public receiver sees a released legacy subtype, never the new value, and the
      // old strict public and callback schemas accept the whole record.
      expect(projected.subtype).toBe(publicSubtype);
      expect(projected.message).toContain(message);
      expect(FrozenLegacySafeFailureSchema.safeParse(projected).success).toBe(true);
      expect(FrozenLegacyCallbackFailureSchema.parse(projected)).toEqual(projected);
    }
  );
});
