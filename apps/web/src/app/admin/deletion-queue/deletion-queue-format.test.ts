import {
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
} from '@kilocode/db/schema-types';
import {
  ATTENTION_TASK_STATUSES,
  DELETION_QUEUE_TAB_VALUES,
  SUCCESSFUL_TASK_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  isActiveRequestStatus,
  isAttentionTaskStatus,
  isSuccessfulTaskStatus,
  isTerminalRequestStatus,
  isUserDeletionRequestStatus,
  isUserDeletionStepStatus,
} from '@/lib/user/deletion-queue/deletion-types';
import { UserDeletionPhase } from '@/lib/user/deletion-queue/deletion-catalog';
import {
  DELETION_QUEUE_TABS,
  DELETION_QUEUE_TAB_LABELS,
  STATUS_BADGE_CLASSES,
  STEP_LABELS,
  buildDeletionProgressGroups,
  deletionNotifyChannel,
  deletionNotifyStepSkipped,
  deletionPreflightProgress,
  deletionStepCountLabel,
  deletionStepDescription,
  deletionStepLabel,
  deletionStepProgressLabel,
  formatActivityDetail,
  parseDeletionEntries,
  parseDeletionQueueTab,
  parseHistoricalDeletionUserIds,
  statusBadgeClass,
} from './deletion-queue-format';

describe('parseHistoricalDeletionUserIds', () => {
  it('preserves opaque case-sensitive IDs and deduplicates pasted lines', () => {
    expect(
      parseHistoricalDeletionUserIds(
        ' oauth/GitHub/User+42 \r\noauth/github/user+42\noauth/GitHub/User+42\nexternal|Opaque ID:42\n'
      )
    ).toEqual(['oauth/GitHub/User+42', 'oauth/github/user+42', 'external|Opaque ID:42']);
  });

  it('does not interpret IDs as emails or ticket references', () => {
    expect(parseHistoricalDeletionUserIds('1234\ncustom,id;value')).toEqual([
      '1234',
      'custom,id;value',
    ]);
    expect(parseHistoricalDeletionUserIds(' \n\r\n')).toEqual([]);
  });
});

describe('parseDeletionEntries', () => {
  it('parses one email per line', () => {
    expect(parseDeletionEntries('user1@example.com\nuser2@example.com')).toEqual([
      { email: 'user1@example.com' },
      { email: 'user2@example.com' },
    ]);
  });

  it('parses email and ticket on the same line', () => {
    expect(parseDeletionEntries('customer@test.com 1001\n jane@company.com #2002')).toEqual([
      { email: 'customer@test.com', pylonTicket: '1001' },
      { email: 'jane@company.com', pylonTicket: '2002' },
    ]);
  });

  it('parses a Pylon issue URL next to an email', () => {
    expect(parseDeletionEntries('jane@company.com https://app.usepylon.com/issues/2002')).toEqual([
      { email: 'jane@company.com', pylonTicket: '2002' },
    ]);
  });

  it('splits comma-separated emails into separate requests', () => {
    expect(parseDeletionEntries('user1@example.com, user2@example.com')).toEqual([
      { email: 'user1@example.com' },
      { email: 'user2@example.com' },
    ]);
  });

  it('parses ticket-only lines', () => {
    expect(parseDeletionEntries('#9999\nhttps://app.usepylon.com/issues/5678')).toEqual([
      { email: '', pylonTicket: '9999' },
      { email: '', pylonTicket: '5678' },
    ]);
  });

  it('skips a segment that contains two emails', () => {
    expect(parseDeletionEntries('first@example.com second@example.com #1234')).toEqual([]);
  });

  it('keeps leftover junk next to a ticket as a malformed email candidate', () => {
    expect(parseDeletionEntries('not-an-email #1234')).toEqual([
      { email: 'not-an-email', pylonTicket: '1234' },
    ]);
  });

  it('keeps a junk-only line as a malformed email candidate', () => {
    expect(parseDeletionEntries('not-an-email')).toEqual([{ email: 'not-an-email' }]);
  });
});

describe('deletion step labels', () => {
  it('labels the Iterable GDPR forget step', () => {
    expect(deletionStepLabel('iterable')).toBe('Iterable');
    expect(deletionStepDescription('iterable')).toBe(
      'Submit GDPR forget request (delete and suppress)'
    );
  });

  it('labels the Factory and API request log cleanup steps', () => {
    expect(deletionStepLabel(UserDeletionStepKey.FactoryData)).toBe('KFactory');
    expect(deletionStepDescription(UserDeletionStepKey.FactoryData)).toBe(
      'Delete owned Factory records and private blobs'
    );
    expect(deletionStepLabel(UserDeletionStepKey.ApiRequestLogs)).toBe('API request logs');
    expect(deletionStepDescription(UserDeletionStepKey.ApiRequestLogs)).toBe(
      'Delete request/response log rows and stored bodies'
    );
  });
});

describe('deletionStepCountLabel', () => {
  it('uses a step-specific verb for known cleanup tasks', () => {
    expect(deletionStepCountLabel('cli_v2_sessions', 12)).toBe('12 deleted');
    expect(deletionStepCountLabel('usage_prompt_prefixes', 340)).toBe('340 scrubbed');
    expect(deletionStepCountLabel('kiloclaw_destroy', 2)).toBe('2 destroyed');
    expect(deletionStepCountLabel('customerio', 1)).toBe('1 removed');
  });
});

describe('deletionStepProgressLabel', () => {
  it('shows scanned usage rows even when nothing was scrubbed', () => {
    expect(deletionStepProgressLabel('usage_prompt_prefixes', 80, 49000)).toBe(
      '80 scrubbed · 49000 scanned'
    );
    expect(deletionStepProgressLabel('usage_prompt_prefixes', 0, 1000)).toBe('1000 scanned');
    expect(deletionStepProgressLabel('cli_v2_sessions', 0, 0)).toBeNull();
  });
});

describe('formatActivityDetail', () => {
  it('shows the step and how many records were processed', () => {
    expect(
      formatActivityDetail({
        stepKey: 'cli_v1_blobs',
        details: { processedCount: 3, errorCode: null },
      })
    ).toBe('CLI v1 · 3 deleted');
  });

  it('includes zero counts so empty work is visible', () => {
    expect(
      formatActivityDetail({
        stepKey: 'cli_v2_sessions',
        details: { processedCount: 0, errorCode: null },
      })
    ).toBe('CLI sessions · 0 deleted');
  });

  it('keeps error codes next to the count', () => {
    expect(
      formatActivityDetail({
        stepKey: 'usage_prompt_prefixes',
        details: { processedCount: 40, errorCode: 'usage_prefix_page_timeout' },
      })
    ).toBe('Usage prompts · 40 scrubbed · usage_prefix_page_timeout');
  });

  it('shows scanned usage rows next to scrubbed prefixes', () => {
    expect(
      formatActivityDetail({
        stepKey: 'usage_prompt_prefixes',
        details: { processedCount: 80, scannedCount: 49000, errorCode: null },
      })
    ).toBe('Usage prompts · 80 scrubbed · 49000 scanned');
  });
});

describe('deletionPreflightProgress', () => {
  it('is current while pending without an attention code', () => {
    expect(deletionPreflightProgress({ status: 'pending', preflightAttentionCode: null })).toBe(
      'current'
    );
  });

  it('is stuck while pending with an attention code', () => {
    expect(
      deletionPreflightProgress({
        status: 'pending',
        preflightAttentionCode: 'delete_ready_missing',
      })
    ).toBe('stuck');
  });

  it('is finished after promotion', () => {
    expect(deletionPreflightProgress({ status: 'in_progress', preflightAttentionCode: null })).toBe(
      'finished'
    );
    expect(deletionPreflightProgress({ status: 'completed', preflightAttentionCode: null })).toBe(
      'finished'
    );
  });

  it('stays idle when cancelled before promotion', () => {
    expect(deletionPreflightProgress({ status: 'cancelled', preflightAttentionCode: null })).toBe(
      'idle'
    );
  });
});

describe('deletionNotifyChannel', () => {
  it.each([null, '#1001'])(
    'has no notification channel for v1 tasks even with ticket %p',
    pylonTicket => {
      expect(
        deletionNotifyChannel({
          pylonTicket,
          tasks: [
            { stepKey: 'customerio', status: 'not_applicable' },
            { stepKey: 'anonymize', status: 'pending' },
          ],
        })
      ).toBe('none');
      expect(deletionNotifyStepSkipped('completion_email', 'none')).toBe(true);
      expect(deletionNotifyStepSkipped('pylon_reply', 'none')).toBe(true);
      expect(deletionNotifyStepSkipped('pylon_finalize', 'none')).toBe(true);
      expect(deletionNotifyStepSkipped('pylon_contact', 'none')).toBe(false);
      expect(deletionNotifyStepSkipped('anonymize', 'none')).toBe(false);
    }
  );

  it('uses the Pylon path when a ticket is present', () => {
    expect(
      deletionNotifyChannel({
        pylonTicket: '#1001',
        tasks: [
          { stepKey: 'pylon_reply', status: 'pending' },
          { stepKey: 'completion_email', status: 'pending' },
        ],
      })
    ).toBe('pylon');
  });

  it('uses the email path when there is no ticket', () => {
    expect(
      deletionNotifyChannel({
        pylonTicket: null,
        tasks: [
          { stepKey: 'pylon_reply', status: 'pending' },
          { stepKey: 'completion_email', status: 'pending' },
        ],
      })
    ).toBe('email');
  });

  it('recovers the Pylon path after the ticket is redacted', () => {
    expect(
      deletionNotifyChannel({
        pylonTicket: null,
        tasks: [
          { stepKey: 'pylon_reply', status: 'succeeded' },
          { stepKey: 'completion_email', status: 'not_applicable' },
        ],
      })
    ).toBe('pylon');
  });
});

describe('deletionNotifyStepSkipped', () => {
  it('skips the unused customer notification for each channel', () => {
    expect(deletionNotifyStepSkipped('completion_email', 'pylon')).toBe(true);
    expect(deletionNotifyStepSkipped('pylon_reply', 'pylon')).toBe(false);
    expect(deletionNotifyStepSkipped('pylon_contact', 'pylon')).toBe(false);
    expect(deletionNotifyStepSkipped('pylon_reply', 'email')).toBe(true);
    expect(deletionNotifyStepSkipped('pylon_finalize', 'email')).toBe(true);
    expect(deletionNotifyStepSkipped('completion_email', 'email')).toBe(false);
    expect(deletionNotifyStepSkipped('pylon_contact', 'email')).toBe(false);
    expect(deletionNotifyStepSkipped('completion_email', 'none')).toBe(true);
    expect(deletionNotifyStepSkipped('pylon_contact', 'none')).toBe(false);
  });
});

describe('buildDeletionProgressGroups', () => {
  const tasks = [
    {
      stepKey: UserDeletionStepKey.Posthog,
      phase: UserDeletionPhase.Teardown,
      status: UserDeletionStepStatus.Succeeded,
      unlocked: true,
    },
    {
      stepKey: UserDeletionStepKey.Anonymize,
      phase: UserDeletionPhase.Anonymize,
      status: UserDeletionStepStatus.Pending,
      unlocked: true,
    },
    {
      stepKey: UserDeletionStepKey.PylonReply,
      phase: UserDeletionPhase.Finalize,
      status: UserDeletionStepStatus.Pending,
      unlocked: false,
    },
    {
      stepKey: UserDeletionStepKey.CompletionEmail,
      phase: UserDeletionPhase.Finalize,
      status: UserDeletionStepStatus.Pending,
      unlocked: false,
    },
    {
      stepKey: UserDeletionStepKey.PylonContact,
      phase: UserDeletionPhase.Finalize,
      status: UserDeletionStepStatus.Pending,
      unlocked: false,
    },
  ];

  it('groups server-ordered tasks by phase and hides unused notification steps', () => {
    const pylonGroups = buildDeletionProgressGroups(tasks, 'pylon');
    expect(pylonGroups.map(group => group.phase)).toEqual([
      UserDeletionPhase.Teardown,
      UserDeletionPhase.Anonymize,
      UserDeletionPhase.Finalize,
    ]);
    expect(pylonGroups[0].tasks.map(task => task.stepKey)).toEqual([UserDeletionStepKey.Posthog]);
    expect(pylonGroups[2].tasks.map(task => task.stepKey)).toEqual([
      UserDeletionStepKey.PylonReply,
      UserDeletionStepKey.PylonContact,
    ]);

    const emailGroups = buildDeletionProgressGroups(tasks, 'email');
    expect(emailGroups[2].tasks.map(task => task.stepKey)).toEqual([
      UserDeletionStepKey.CompletionEmail,
      UserDeletionStepKey.PylonContact,
    ]);

    const noneGroups = buildDeletionProgressGroups(tasks, 'none');
    expect(noneGroups.map(group => group.phase)).toEqual([
      UserDeletionPhase.Teardown,
      UserDeletionPhase.Anonymize,
      UserDeletionPhase.Finalize,
    ]);
    expect(noneGroups[2].tasks.map(task => task.stepKey)).toEqual([
      UserDeletionStepKey.PylonContact,
    ]);
  });

  it('renders future catalog steps by phase without client changes', () => {
    const groups = buildDeletionProgressGroups(
      [
        ...tasks,
        {
          stepKey: 'future_cleanup',
          phase: UserDeletionPhase.Teardown,
          status: UserDeletionStepStatus.Pending,
          unlocked: true,
        },
      ],
      'pylon'
    );
    expect(groups[0].tasks.map(task => task.stepKey)).toEqual([
      UserDeletionStepKey.Posthog,
      'future_cleanup',
    ]);
  });
});

describe('parseDeletionQueueTab', () => {
  it('accepts the remaining tabs and falls back unknown values to open', () => {
    expect(parseDeletionQueueTab('open')).toBe('open');
    expect(parseDeletionQueueTab('needs_attention')).toBe('needs_attention');
    expect(parseDeletionQueueTab('paused')).toBe('open');
    expect(parseDeletionQueueTab('manual_action')).toBe('needs_attention');
  });
});

describe('deletion queue contracts', () => {
  it('derives one label and tab entry per canonical queue tab', () => {
    expect([...DELETION_QUEUE_TAB_VALUES]).toEqual([
      'open',
      'needs_attention',
      'rate_limited',
      'in_progress',
      'completed',
      'cancelled',
    ]);
    expect(DELETION_QUEUE_TABS.map(tab => tab.value)).toEqual([...DELETION_QUEUE_TAB_VALUES]);
    for (const tab of DELETION_QUEUE_TAB_VALUES) {
      expect(DELETION_QUEUE_TAB_LABELS[tab]).toBeTruthy();
      expect(parseDeletionQueueTab(tab)).toBe(tab);
    }
  });

  it('keeps step labels exhaustive over the canonical step keys', () => {
    expect(Object.keys(STEP_LABELS).sort()).toEqual(Object.values(UserDeletionStepKey).sort());
    expect(deletionStepLabel('toString')).toBe('ToString');
    expect(deletionStepDescription('toString')).toBe('');
    expect(deletionStepLabel('__proto__')).toBe(' proto ');
    expect(deletionStepDescription('__proto__')).toBe('');
  });

  it('keeps badge classes exhaustive over request and step statuses', () => {
    expect(Object.keys(STATUS_BADGE_CLASSES).sort()).toEqual(
      [
        ...new Set([
          ...Object.values(UserDeletionRequestStatus),
          ...Object.values(UserDeletionStepStatus),
        ]),
      ].sort()
    );
    expect(statusBadgeClass('pending')).toBe(
      'border-border bg-secondary text-secondary-foreground'
    );
    expect(statusBadgeClass('not_a_status')).toBe(
      'border-border bg-secondary text-secondary-foreground'
    );
    expect(statusBadgeClass('toString')).toBe(
      'border-border bg-secondary text-secondary-foreground'
    );
    expect(statusBadgeClass('__proto__')).toBe(
      'border-border bg-secondary text-secondary-foreground'
    );
    expect(statusBadgeClass('constructor')).toBe(
      'border-border bg-secondary text-secondary-foreground'
    );
  });

  it('classifies every status through the shared status groups', () => {
    expect([...SUCCESSFUL_TASK_STATUSES].sort()).toEqual(
      [
        UserDeletionStepStatus.ManuallyVerified,
        UserDeletionStepStatus.NotApplicable,
        UserDeletionStepStatus.Succeeded,
      ].sort()
    );
    expect([...ATTENTION_TASK_STATUSES].sort()).toEqual(
      [UserDeletionStepStatus.ManualActionRequired, UserDeletionStepStatus.NeedsAttention].sort()
    );
    expect([...TERMINAL_REQUEST_STATUSES].sort()).toEqual(
      [UserDeletionRequestStatus.Cancelled, UserDeletionRequestStatus.Completed].sort()
    );
    for (const status of Object.values(UserDeletionRequestStatus)) {
      expect(isUserDeletionRequestStatus(status)).toBe(true);
      expect(isActiveRequestStatus(status) !== isTerminalRequestStatus(status)).toBe(true);
    }
    for (const status of Object.values(UserDeletionStepStatus)) {
      expect(isUserDeletionStepStatus(status)).toBe(true);
      expect(isSuccessfulTaskStatus(status) || isAttentionTaskStatus(status)).toBe(
        status === UserDeletionStepStatus.Succeeded ||
          status === UserDeletionStepStatus.NotApplicable ||
          status === UserDeletionStepStatus.ManuallyVerified ||
          status === UserDeletionStepStatus.NeedsAttention ||
          status === UserDeletionStepStatus.ManualActionRequired
      );
    }
    expect(isUserDeletionRequestStatus('not_a_status')).toBe(false);
    expect(isUserDeletionStepStatus('not_a_status')).toBe(false);
  });
});
