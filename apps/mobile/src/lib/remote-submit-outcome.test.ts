import { type KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { describe, expect, it } from 'vitest';

import { type InstancePickerInstance } from '@/lib/picker-bridge';

import {
  remoteSpawnInstanceDisconnectedNote,
  remoteSpawnNonRetryableToast,
  remoteSpawnRetryableToast,
  type RemoteSubmitOutcomeAction,
  resolveRemoteSubmitOutcome,
} from './remote-submit-outcome';

const SESSION_ID: KiloSessionId = 'ses_12345678901234567890123456' as KiloSessionId;
const CONNECTION_ID = 'conn-abc123';

function instance(
  connectionId: string,
  overrides: Partial<InstancePickerInstance> = {}
): InstancePickerInstance {
  return {
    connectionId,
    name: 'laptop',
    projectName: 'kilo',
    kind: 'cli',
    startedAt: null,
    gitBranch: null,
    ...overrides,
  };
}

describe('resolveRemoteSubmitOutcome', () => {
  describe('ready outcome', () => {
    it('returns a navigate action with the sessionID', () => {
      const result: RemoteSubmitOutcomeAction = resolveRemoteSubmitOutcome({
        outcome: { status: 'ready', sessionID: SESSION_ID },
        refetchedInstances: [],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result).toEqual({ kind: 'navigate', sessionID: SESSION_ID });
    });

    it('ignores the refetchedInstances and selectedInstance', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'ready', sessionID: SESSION_ID },
        refetchedInstances: [instance(CONNECTION_ID)],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('navigate');
    });
  });

  describe('retryable outcome', () => {
    it('returns a retryable action with the fixed toast copy', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [instance(CONNECTION_ID)],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.toast).toBe(remoteSpawnRetryableToast());
        expect(result.shouldRefetchInstances).toBe(true);
      }
    });

    it('sets shouldResetSelectionToCloudAgent to false when the connectionId is still present', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [instance(CONNECTION_ID), instance('conn-other')],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.shouldResetSelectionToCloudAgent).toBe(false);
        expect(result.showInstanceDisconnectedNote).toBe(false);
      }
    });

    it('keeps the selection when the host reconnected with a new connectionId', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [
          instance('conn-reconnected'),
          instance('conn-other', { name: 'desktop', projectName: 'other' }),
        ],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.shouldResetSelectionToCloudAgent).toBe(false);
        expect(result.showInstanceDisconnectedNote).toBe(false);
      }
    });

    it('resets when no live row matches the selection', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [
          instance('conn-other', { name: 'desktop', projectName: 'other' }),
          instance('conn-same-name', { projectName: 'other-repo' }),
        ],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.shouldResetSelectionToCloudAgent).toBe(true);
        expect(result.showInstanceDisconnectedNote).toBe(true);
      }
    });

    it('sets shouldResetSelectionToCloudAgent to true when the list is empty', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.shouldResetSelectionToCloudAgent).toBe(true);
        expect(result.showInstanceDisconnectedNote).toBe(true);
      }
    });

    it('sets shouldResetSelectionToCloudAgent to true when selectedInstance is null', () => {
      // Edge case: if the user somehow triggered a spawn with no
      // selection (shouldn't happen, but defensive), we reset to null
      // (no-op) and show the note.
      const result = resolveRemoteSubmitOutcome({
        outcome: { status: 'retryable', reason: 'timeout', cause: new Error('timeout') },
        refetchedInstances: [instance(CONNECTION_ID)],
        selectedInstance: null,
      });
      expect(result.kind).toBe('retryable');
      if (result.kind === 'retryable') {
        expect(result.shouldResetSelectionToCloudAgent).toBe(true);
        expect(result.showInstanceDisconnectedNote).toBe(true);
      }
    });
  });

  describe('nonRetryable outcome', () => {
    it('returns a nonRetryable action with the fixed toast copy', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: {
          status: 'nonRetryable',
          reason: 'CLI_UPGRADE_REQUIRED',
          cause: new Error('CLI_UPGRADE_REQUIRED'),
        },
        refetchedInstances: [instance(CONNECTION_ID)],
        selectedInstance: instance(CONNECTION_ID),
      });
      expect(result).toEqual({
        kind: 'nonRetryable',
        toast: remoteSpawnNonRetryableToast(),
      });
    });

    it('ignores the refetchedInstances and selectedInstance', () => {
      const result = resolveRemoteSubmitOutcome({
        outcome: {
          status: 'nonRetryable',
          reason: 'CLI_UPGRADE_REQUIRED',
          cause: new Error('CLI_UPGRADE_REQUIRED'),
        },
        refetchedInstances: [],
        selectedInstance: null,
      });
      expect(result.kind).toBe('nonRetryable');
    });
  });

  describe('toast copy constants', () => {
    it('exports the instance-disconnected note as a constant', () => {
      expect(remoteSpawnInstanceDisconnectedNote()).toBe(
        'The selected instance disconnected. Start a session on Cloud Agent or pick another instance.'
      );
    });
  });
});
