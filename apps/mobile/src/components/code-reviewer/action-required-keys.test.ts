import { CODE_REVIEW_ACTION_REQUIRED_REASONS } from '@kilocode/app-shared/code-review';
import { describe, expect, it } from 'vitest';

import {
  ACTION_REQUIRED_KEYS,
  isSupportedActionRequiredReason,
  RECOVERY_KIND,
  resolveActionRequiredPresentation,
} from './action-required-keys';

type ActionRequiredStateFixture = {
  reason: string;
  detectedAt: string;
  lastSeenAt: string;
  triggeringReviewId?: string;
  lastErrorMessage: string;
  emailSentAt?: string;
  [field: string]: unknown;
};

// Snapshot of the N-1 client's strict reader: it only understands the six
// reasons that shipped before newer-server fields existed, and ignores any
// additive fields in a payload. It throws on reasons it does not know.
const N_MINUS_ONE_READER = {
  github_installation_required: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.githubInstallationRequired.description',
    recoveryLabel: 'codeReviewer.actionRequired.githubInstallationRequired.recoveryLabel',
    recoveryKind: 'github-app',
  },
  github_ip_allow_list: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.githubIpAllowList.description',
    recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
    recoveryKind: 'support',
  },
  gitlab_project_access_required: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.gitlabProjectAccessRequired.description',
    recoveryLabel: 'codeReviewer.actionRequired.gitlabProjectAccessRequired.recoveryLabel',
    recoveryKind: 'gitlab-integration',
  },
  byok_invalid_key: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.byokInvalidKey.description',
    recoveryLabel: 'codeReviewer.actionRequired.byokInvalidKey.recoveryLabel',
    recoveryKind: 'byok',
  },
  selected_model_unavailable: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.selectedModelUnavailable.description',
    recoveryLabel: 'codeReviewer.actionRequired.selectedModelUnavailable.recoveryLabel',
    recoveryKind: 'model',
  },
  repeated_repository_clone_timeout: {
    title: 'codeReviewer.actionRequired.title',
    description: 'codeReviewer.actionRequired.repeatedRepositoryCloneTimeout.description',
    recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
    recoveryKind: 'support',
  },
} as const;

type NMinusOneReason = keyof typeof N_MINUS_ONE_READER;

function isNMinusOneReason(reason: unknown): reason is NMinusOneReason {
  return typeof reason === 'string' && Object.hasOwn(N_MINUS_ONE_READER, reason);
}

function replayThroughNMinusOneStrictReader(fixture: ActionRequiredStateFixture) {
  if (!isNMinusOneReason(fixture.reason)) {
    throw new Error(`N-1 reader rejected unknown reason: ${fixture.reason}`);
  }
  return N_MINUS_ONE_READER[fixture.reason];
}

const KNOWN_REASONS = Object.keys(N_MINUS_ONE_READER) as NMinusOneReason[];

// Persisted N-1 payloads replayed through HEAD. These carry the full persisted
// state shape an older server/client could store.
const N_MINUS_ONE_PERSISTED_FIXTURES: ActionRequiredStateFixture[] = KNOWN_REASONS.map(
  (reason, index) => ({
    reason,
    detectedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
    lastSeenAt: `2026-01-0${index + 1}T01:00:00.000Z`,
    ...(index % 2 === 0 ? { triggeringReviewId: `review-${index + 1}` } : {}),
    lastErrorMessage: `diagnostic-${index + 1}`,
    ...(index % 3 === 0 ? { emailSentAt: `2026-01-0${index + 1}T02:00:00.000Z` } : {}),
  })
);

// HEAD payloads include additive fields a newer HEAD/database schema might
// write, while keeping the reason set that N-1 readers understand.
const HEAD_KNOWN_FIXTURES: ActionRequiredStateFixture[] = KNOWN_REASONS.map((reason, index) => ({
  reason,
  detectedAt: `2026-02-0${index + 1}T00:00:00.000Z`,
  lastSeenAt: `2026-02-0${index + 1}T01:00:00.000Z`,
  lastErrorMessage: `diagnostic-${index + 1}`,
  futureMetadata: { schemaVersion: 2 },
  acknowledgedAt: null,
}));

// Payloads from a server newer than this pinned build, including prototype
// member names and empty strings that must never resolve via inherited lookups.
const NEWER_SERVER_FIXTURES: ActionRequiredStateFixture[] = [
  'future_reason',
  'constructor',
  '__proto__',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'GITHUB_INSTALLATION_REQUIRED',
  ' github_installation_required ',
  '',
].map((reason, index) => ({
  reason,
  detectedAt: `2026-03-0${index + 1}T00:00:00.000Z`,
  lastSeenAt: `2026-03-0${index + 1}T01:00:00.000Z`,
  lastErrorMessage: `diagnostic-${index + 1}`,
  newServerField: 'additive',
  retryCount: index,
}));

describe('resolveActionRequiredPresentation fixture replay', () => {
  it.each(N_MINUS_ONE_PERSISTED_FIXTURES)(
    'resolves N-1 persisted reason $reason through HEAD identically to N-1',
    fixture => {
      const expected = replayThroughNMinusOneStrictReader(fixture);
      const actual = resolveActionRequiredPresentation(fixture.reason);

      expect(actual.keys).toEqual({
        title: expected.title,
        description: expected.description,
        recoveryLabel: expected.recoveryLabel,
      });
      expect(actual.recoveryKind).toBe(expected.recoveryKind);
    }
  );

  it.each(HEAD_KNOWN_FIXTURES)(
    'keeps HEAD fixture for $reason readable by an N-1 strict reader',
    fixture => {
      const expected = replayThroughNMinusOneStrictReader(fixture);
      const actual = resolveActionRequiredPresentation(fixture.reason);

      expect(actual.keys).toEqual({
        title: expected.title,
        description: expected.description,
        recoveryLabel: expected.recoveryLabel,
      });
      expect(actual.recoveryKind).toBe(expected.recoveryKind);
    }
  );

  it.each(NEWER_SERVER_FIXTURES)(
    'renders the safe support fallback for newer-server reason "$reason"',
    fixture => {
      const actual = resolveActionRequiredPresentation(fixture.reason);

      expect(actual.keys).toEqual({
        title: 'codeReviewer.actionRequired.title',
        recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
      });
      expect(actual.keys.description).toBeUndefined();
      expect(actual.recoveryKind).toBe('support');
      if (fixture.reason !== '') {
        expect(JSON.stringify(actual)).not.toContain(fixture.reason);
      }
    }
  );

  it.each(NEWER_SERVER_FIXTURES)(
    'still rejects newer-server reason "$reason" in the N-1 strict reader',
    fixture => {
      expect(() => replayThroughNMinusOneStrictReader(fixture)).toThrow();
    }
  );

  it('keeps every known reason in both maps with its own entry', () => {
    for (const reason of KNOWN_REASONS) {
      expect(Object.hasOwn(ACTION_REQUIRED_KEYS, reason)).toBe(true);
      const actual = resolveActionRequiredPresentation(reason);
      expect(actual.keys.description).toBeDefined();
      expect(actual.recoveryKind).toBe(N_MINUS_ONE_READER[reason].recoveryKind);
    }
  });

  it('falls back when a canonical reason is missing from a mobile catalog map', () => {
    const reason = 'github_installation_required';
    const actionableKeys = ACTION_REQUIRED_KEYS as Record<string, unknown>;
    const recoveryKinds = RECOVERY_KIND as Record<string, unknown>;
    const savedKeys = actionableKeys[reason];
    const savedRecoveryKind = recoveryKinds[reason];

    try {
      Reflect.deleteProperty(actionableKeys, reason);
      expect(resolveActionRequiredPresentation(reason)).toEqual({
        keys: {
          title: 'codeReviewer.actionRequired.title',
          recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
        },
        recoveryKind: 'support',
      });

      actionableKeys[reason] = savedKeys;
      Reflect.deleteProperty(recoveryKinds, reason);
      expect(resolveActionRequiredPresentation(reason)).toEqual({
        keys: {
          title: 'codeReviewer.actionRequired.title',
          recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
        },
        recoveryKind: 'support',
      });
    } finally {
      actionableKeys[reason] = savedKeys;
      recoveryKinds[reason] = savedRecoveryKind;
    }
  });

  it('accepts only reasons present in the shared classifier and both mobile maps', () => {
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      expect(isSupportedActionRequiredReason(reason)).toBe(true);
    }
    for (const fixture of NEWER_SERVER_FIXTURES) {
      expect(isSupportedActionRequiredReason(fixture.reason)).toBe(false);
    }
  });

  it('keeps both mobile catalog maps in lockstep with the shared canonical reason list', () => {
    const canonicalReasons = [...CODE_REVIEW_ACTION_REQUIRED_REASONS].sort();
    const actionableReasons = Object.keys(ACTION_REQUIRED_KEYS).sort();
    const recoveryReasons = Object.keys(RECOVERY_KIND).sort();

    expect(actionableReasons).toEqual(canonicalReasons);
    expect(recoveryReasons).toEqual(canonicalReasons);
    for (const reason of CODE_REVIEW_ACTION_REQUIRED_REASONS) {
      const actual = resolveActionRequiredPresentation(reason);
      expect(actual.keys).toBe(ACTION_REQUIRED_KEYS[reason]);
      expect(actual.recoveryKind).toBe(RECOVERY_KIND[reason]);
      expect(actual.keys.description).toBeDefined();
    }
  });

  it('falls back when a mobile catalog map contains a reason the shared reader rejects', () => {
    const reason = 'future_reason';
    const sharedActionableKeys = ACTION_REQUIRED_KEYS as Record<string, unknown>;
    const sharedRecoveryKinds = RECOVERY_KIND as Record<string, unknown>;

    try {
      sharedActionableKeys[reason] = {
        title: 'codeReviewer.actionRequired.title',
        description: 'codeReviewer.actionRequired.futureReason.description',
        recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
      };
      sharedRecoveryKinds[reason] = 'support';
      expect(resolveActionRequiredPresentation(reason)).toEqual({
        keys: {
          title: 'codeReviewer.actionRequired.title',
          recoveryLabel: 'codeReviewer.actionRequired.recoveryLabel',
        },
        recoveryKind: 'support',
      });
    } finally {
      Reflect.deleteProperty(sharedActionableKeys, reason);
      Reflect.deleteProperty(sharedRecoveryKinds, reason);
    }
  });
});
