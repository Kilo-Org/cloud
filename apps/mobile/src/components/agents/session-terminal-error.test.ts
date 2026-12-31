/* eslint-disable max-lines -- one suite pins every terminal class's copy, retryability, and code mapping. */
import { describe, expect, it } from 'vitest';

import { type SdkStatusMessageCode } from '@kilocode/cloud-agent-sdk';

import { i18n } from '@/i18n';

import { type MessageFailure } from './message-failure-state';
import {
  classifyTerminalError,
  describeSessionRuntimeFailure,
  describeTerminalFailure,
  resolveSessionTerminalError,
  sessionStatusErrorMessage,
  statusIndicatorDuplicatesMessageFailure,
} from './session-terminal-error';
import { describeChildHistoryFailure } from './child-session-history-failure';
import { buildTerminalErrorCopyText } from './terminal-error-copy-text';

it.each(['sandbox_unreachable', 'The sandbox service did not respond. Try again.'])(
  'shows the sandbox connection error for a failed first send without preparation history (%s)',
  message => {
    const expected = i18n.t('agentChat.preparation.errorConnectionLost');
    const statusIndicator = { type: 'error', message };

    expect(sessionStatusErrorMessage(statusIndicator)).toBe(expected);
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toMatchObject({ message: expected, retryable: true });
  }
);

describe('classifyTerminalError', () => {
  it.each([
    ['You are not authorized to use the Cloud Agent.', 'permission'],
    ['Insufficient credits. Please add at least $1 to continue using Cloud Agent.', 'credits'],
    // The Durable Object's safe projection lowercases the phrase; the same
    // failure must classify the same way.
    ['Assistant request failed: insufficient credits', 'credits'],
    ['Previous task is still finishing up. Please wait a moment.', 'busy'],
    [
      'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.',
      'model',
    ],
    ['This session is no longer available.', 'gone'],
    ['Service is unavailable right now. Please try again.', 'unavailable'],
    ['Service is temporarily unavailable. Please retry in a moment.', 'unavailable'],
    ['Connection lost. Please retry in a moment.', 'transient'],
    ['Connection failed. Please retry in a moment.', 'transient'],
    ['Something went wrong. Please retry in a moment.', 'transient'],
    ['some unexpected failure', 'unknown'],
    ['', 'unknown'],
  ] as const)('classifies %s', (message, expected) => {
    expect(classifyTerminalError(message)).toBe(expected);
  });
});

describe('describeTerminalFailure', () => {
  // One case per class. Each raw string is what the session manager's
  // `formatError` (or the Durable Object's projection) writes into the child
  // sheet's hydration state and error atom, so the sheet renders catalog copy
  // and a Retry only where one can help.
  it.each([
    {
      message: 'Connection lost. Please retry in a moment.',
      variant: 'server',
      key: 'agentChat.session.connectionTrouble',
      retryable: true,
    },
    {
      message: 'Service is unavailable right now. Please try again.',
      variant: 'server',
      key: 'agentChat.session.serviceUnavailable',
      retryable: true,
    },
    {
      message: 'Previous task is still finishing up. Please wait a moment.',
      variant: 'server',
      key: 'agentChat.session.previousTaskFinishing',
      retryable: true,
    },
    {
      message: 'This session is no longer available.',
      variant: 'not-found',
      key: 'queryError.notFoundDescription',
      retryable: false,
    },
    {
      message: 'You are not authorized to use the Cloud Agent.',
      variant: 'permission',
      key: 'queryError.permissionDescription',
      retryable: false,
    },
    {
      message: 'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
      variant: 'server',
      key: 'agentChat.session.notEnoughCredits',
      retryable: false,
    },
    {
      message: 'Selected model is unavailable for Cloud Agent.',
      variant: 'server',
      key: 'agentChat.session.modelUnavailable',
      retryable: false,
    },
    {
      message: 'some unexpected failure',
      variant: 'server',
      key: 'agentChat.session.failedToLoadDetails',
      retryable: false,
    },
  ] as const)('describes $message', ({ message, variant, key, retryable }) => {
    expect(describeTerminalFailure(message)).toEqual({
      variant,
      message: i18n.t(key),
      retryable,
      retryWith: 'session',
      detail: message,
      title: expect.any(String),
    });
  });

  it('keeps the untranslated original in detail', () => {
    const raw = 'Connection lost. Please retry in a moment.';
    expect(describeTerminalFailure(raw).detail).toBe(raw);
  });
});

describe('describeSessionRuntimeFailure', () => {
  // The child sheet's `sessionError` is a failed agent run, not a failed page
  // load: every copy here must match what the sheet's transcript banner shows
  // for the same value through `sessionStatusErrorMessage`.
  it.each([
    ['Runtime failure', 'agentChat.messageFailure.assistantFailed'],
    ['This session is no longer available.', 'queryError.notFoundDescription'],
    ['Connection lost. Please retry in a moment.', 'agentChat.session.connectionTrouble'],
  ] as const)('describes %s', (message, key) => {
    expect(describeSessionRuntimeFailure(message)).toEqual({
      message: i18n.t(key),
      detail: message,
    });
  });

  it('never names a page-load failure for an unrecognized runtime error', () => {
    expect(describeSessionRuntimeFailure('Runtime failure').message).not.toBe(
      i18n.t('agentChat.session.failedToLoadDetails')
    );
  });

  it('passes the Durable Object safety projection through unchanged', () => {
    const raw = 'Assistant request failed: model not found';
    expect(describeSessionRuntimeFailure(raw)).toEqual({ message: raw, detail: raw });
  });
});

describe('describeChildHistoryFailure', () => {
  // The typed failure of a child's first-page read decides both the copy and
  // whether a Retry can recover it. The copy names the child as a sub-agent,
  // the child sheet's own surface; the wire sentence stays in `detail`.
  it.each([
    {
      kind: 'retryable_failure' as const,
      message: 'Session history temporarily unavailable',
      key: 'agentChat.childSessionSheet.historyTemporarilyUnavailable',
      retryable: true,
    },
    {
      kind: 'too_large' as const,
      message: 'Session history too large to load',
      key: 'agentChat.childSessionSheet.historyTooLarge',
      retryable: false,
    },
    {
      kind: 'invalid_data' as const,
      message: 'Session history is unavailable',
      key: 'agentChat.childSessionSheet.historyUnavailable',
      retryable: false,
    },
  ])('describes the %s kind', ({ kind, message, key, retryable }) => {
    expect(describeChildHistoryFailure({ kind, message })).toEqual({
      variant: 'server',
      title: i18n.t('agentChat.session.couldNotLoadThisSession'),
      message: i18n.t(key),
      retryable,
      retryWith: 'session',
      detail: message,
    });
  });

  it('classifies an untyped failure from its sentence', () => {
    // A null kind is a failure the paged read never typed — a dropped
    // transport, or a worker 404 for a gone child — so it resolves exactly as
    // any other raw SDK error string.
    const message = 'Connection lost. Please retry in a moment.';
    expect(describeChildHistoryFailure({ kind: null, message })).toEqual(
      describeTerminalFailure(message)
    );
  });
});

const indicatorFor = (message: string) => ({
  error: null,
  statusIndicator: { type: 'error' as const, message },
  messageCount: 0,
  hasFailedPreparation: false,
});

const codedIndicatorFor = (message: string, code: SdkStatusMessageCode) => ({
  error: null,
  statusIndicator: { type: 'error' as const, message, code },
  messageCount: 0,
  hasFailedPreparation: false,
});

describe('resolveSessionTerminalError', () => {
  it('returns null when there are messages', () => {
    expect(
      resolveSessionTerminalError({
        error: 'boom',
        statusIndicator: { type: 'error', message: 'Connection lost. Please retry in a moment.' },
        messageCount: 1,
        hasFailedPreparation: false,
      })
    ).toBeNull();
  });

  // A run whose sandbox preparation failed has no messages at all: the failed
  // group is its own failure statement, with the stage and reason, and the
  // question row keeps the Retry and Copy the page-load card would replace.
  it('returns null when a failed preparation row is all the open has', () => {
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: { type: 'error', message: 'Connection lost. Please retry in a moment.' },
        messageCount: 0,
        hasFailedPreparation: true,
      })
    ).toBeNull();
    expect(
      resolveSessionTerminalError({
        error: 'boom',
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: true,
      })
    ).toBeNull();
  });

  it('keeps today’s result when the preparation row has not failed', () => {
    // A running or completed preparation is still a load in progress or a loaded
    // run, so the card answers exactly as it did before the field existed.
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: { type: 'error', message: 'Connection lost. Please retry in a moment.' },
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Connection trouble. Please retry in a moment.',
      retryable: true,
      retryWith: 'session',
      detail: 'Connection lost. Please retry in a moment.',
    });
    expect(
      resolveSessionTerminalError({
        error: 'boom',
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Failed to load session details',
      retryable: true,
      retryWith: 'session',
      detail: 'boom',
    });
  });

  it('returns null when there is no error and no error indicator', () => {
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toBeNull();
  });

  it('ignores a non-error indicator', () => {
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: { type: 'info', message: 'Session stopped' },
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toBeNull();
  });

  it('shows translated copy for the error atom and keeps the original for Copy', () => {
    expect(
      resolveSessionTerminalError({
        error: 'boom',
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Failed to load session details',
      retryable: true,
      retryWith: 'session',
      detail: 'boom',
    });
  });

  it.each([
    ['too_large', 'agentChat.session.historyTooLarge'],
    ['invalid_data', 'agentChat.session.historyUnavailable'],
  ] as const)(
    'offers no Retry for a stored transcript that cannot be read: %s',
    (kind, copyKey) => {
      // The stored page is oversize or unreadable, so the same read answers the
      // same way every time. The kind decides the terminal state, not the error
      // sentence, so the arbitrary wire text stays in `detail` and the reader
      // gets the kind's own copy instead of a Retry that cannot succeed.
      expect(
        resolveSessionTerminalError({
          error: 'boom',
          statusIndicator: null,
          messageCount: 0,
          hasFailedPreparation: false,
          historyFailureKind: kind,
        })
      ).toEqual({
        variant: 'server',
        title: i18n.t('agentChat.session.couldNotLoadThisSession'),
        message: i18n.t(copyKey),
        retryable: false,
        retryWith: 'session',
        detail: 'boom',
      });
    }
  );

  it('names the temporary outage and offers Retry for a retryable transcript read failure', () => {
    // The kind names a temporary outage of this app's own read, not a sentence
    // the transport forwarded, so the reader gets the history copy under the
    // page-load title and a Retry that can recover it.
    expect(
      resolveSessionTerminalError({
        error: 'Session history temporarily unavailable',
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
        historyFailureKind: 'retryable_failure',
      })
    ).toEqual({
      variant: 'server',
      title: i18n.t('agentChat.session.couldNotLoadThisSession'),
      message: i18n.t('agentChat.session.historyTemporarilyUnavailable'),
      retryable: true,
      retryWith: 'session',
      detail: 'Session history temporarily unavailable',
    });
  });

  it('does not decide retry-vs-terminal from the error sentence alone', () => {
    // A failure whose kind the manager did not carry (for example a plain
    // transport failure) is classified like any other error: the transcript
    // sentence is terminal only when its kind says so.
    expect(
      resolveSessionTerminalError({
        error: 'Session history too large to load',
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toMatchObject({ retryable: true });
  });

  it.each([
    {
      message: 'You are not authorized to use the Cloud Agent.',
      variant: 'permission',
      title: 'Access denied',
      copy: "You don't have permission to view this.",
    },
    {
      message: 'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
      variant: 'server',
      title: "Couldn't load this session",
      copy: 'Not enough credits for this request. Add credits and try again.',
    },
    {
      message: 'Selected model is unavailable for Cloud Agent. Choose another available model.',
      variant: 'server',
      title: "Couldn't load this session",
      copy: "This model isn't available for Cloud Agent. Choose another model and try again.",
    },
    {
      message: 'This session is no longer available.',
      variant: 'not-found',
      title: 'Not found',
      copy: 'This item may have been removed or is no longer available.',
    },
  ] as const)(
    'offers no Retry for a permanent transport failure: $message',
    ({ message, variant, title, copy }) => {
      // The transport forwards the server's own failure text onto the error atom.
      // A denial, an empty wallet, an unusable model and a session the server no
      // longer has all answer a second open the same way, so the reader gets the
      // class copy that names what to change instead of a Retry.
      expect(
        resolveSessionTerminalError({
          error: message,
          statusIndicator: null,
          messageCount: 0,
          hasFailedPreparation: false,
        })
      ).toEqual({
        variant,
        title,
        message: copy,
        retryable: false,
        retryWith: 'session',
        detail: message,
      });
    }
  );

  it('never shows the English transport message to the reader', () => {
    const resolved = resolveSessionTerminalError(
      indicatorFor('Connection failed. Please retry in a moment.')
    );
    expect(resolved).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Connection trouble. Please retry in a moment.',
      retryable: true,
      retryWith: 'session',
      detail: 'Connection failed. Please retry in a moment.',
    });
  });

  it('classifies a permission indicator as non-retryable', () => {
    expect(
      resolveSessionTerminalError(indicatorFor('You are not authorized to use the Cloud Agent.'))
    ).toEqual({
      variant: 'permission',
      title: 'Access denied',
      message: "You don't have permission to view this.",
      retryable: false,
      retryWith: 'session',
      detail: 'You are not authorized to use the Cloud Agent.',
    });
  });

  // The code names the failure on its own; the transport's English detail still
  // reaches Copy untouched.
  it('classifies a coded disconnect as retryable and preserves the detail', () => {
    expect(
      resolveSessionTerminalError(
        codedIndicatorFor('Connection lost. Please retry in a moment.', 'connection-lost')
      )
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Connection trouble. Please retry in a moment.',
      retryable: true,
      retryWith: 'session',
      detail: 'Connection lost. Please retry in a moment.',
    });
  });

  it('classifies a coded session termination as non-retryable', () => {
    expect(
      resolveSessionTerminalError(codedIndicatorFor('Session terminated', 'session-terminated'))
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Failed to load session details',
      retryable: false,
      retryWith: 'session',
      detail: 'Session terminated',
    });
  });

  // A session-ingest outage reaches the mobile first open as this code, so the
  // page-load card must keep its Retry: the same open succeeds once ingest is back.
  it('keeps Retry for a coded temporary service outage', () => {
    expect(
      resolveSessionTerminalError(
        codedIndicatorFor(
          'Service is temporarily unavailable. Please retry in a moment.',
          'service-temporarily-unavailable'
        )
      )
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: i18n.t('agentChat.session.serviceUnavailable'),
      retryable: true,
      retryWith: 'session',
      detail: 'Service is temporarily unavailable. Please retry in a moment.',
    });
  });

  // The SDK's own lost-transport code is a retryable failure whatever type the
  // indicator carries: a screen that kept the skeleton beside the status line
  // showed a loading state and a failure in the same frame.
  it.each(['error', 'info', 'progress', 'warning'] as const)(
    'resolves the lost-transport code carried by a %s indicator',
    type => {
      expect(
        resolveSessionTerminalError({
          error: null,
          statusIndicator: {
            type,
            message: 'Agent connection lost',
            code: 'agent-connection-lost',
          },
          messageCount: 0,
          hasFailedPreparation: false,
        })
      ).toEqual({
        variant: 'server',
        title: "Couldn't load this session",
        message: 'Connection trouble. Please retry in a moment.',
        retryable: true,
        retryWith: 'session',
        detail: 'Agent connection lost',
      });
    }
  );

  it('resolves an exhausted app-wide leg while the open still has nothing to show', () => {
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: null,
        messageCount: 0,
        hasFailedPreparation: false,
        connectionLost: true,
      })
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: 'Connection trouble. Please retry in a moment.',
      retryable: true,
      retryWith: 'connection',
      detail: '',
    });
  });

  it('leaves a loaded transcript to its own status line when the connection is lost', () => {
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: {
          type: 'error',
          message: 'Agent connection lost',
          code: 'agent-connection-lost',
        },
        messageCount: 2,
        hasFailedPreparation: false,
        connectionLost: true,
      })
    ).toBeNull();
  });

  it.each([
    ['Connection lost. Please retry in a moment.', true],
    ['Previous task is still finishing up. Please wait a moment.', true],
    ['Service is unavailable right now. Please try again.', true],
    ['Insufficient credits. Please add at least $1 to continue using Cloud Agent.', false],
    ['You are not authorized to use the Cloud Agent.', false],
    ['some unexpected failure', false],
    // A Retry cannot recover either of these: the user has to change the model
    // or leave the session.
    [
      'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.',
      false,
    ],
    ['This session is no longer available.', false],
  ] as const)('offers retry for %s: %s', (message, retryable) => {
    expect(resolveSessionTerminalError(indicatorFor(message))?.retryable).toBe(retryable);
  });

  it('keeps the selected-model error out of the service-outage class', () => {
    expect(
      resolveSessionTerminalError(
        indicatorFor(
          'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.'
        )
      )
    ).toEqual({
      variant: 'server',
      title: "Couldn't load this session",
      message: "This model isn't available for Cloud Agent. Choose another model and try again.",
      retryable: false,
      retryWith: 'session',
      detail:
        'Selected model is unavailable for Cloud Agent. Choose another available model or select a different agent, then try again.',
    });
  });

  it('shows a gone session as not found', () => {
    expect(
      resolveSessionTerminalError(indicatorFor('This session is no longer available.'))
    ).toEqual({
      variant: 'not-found',
      title: 'Not found',
      message: 'This item may have been removed or is no longer available.',
      retryable: false,
      retryWith: 'session',
      detail: 'This session is no longer available.',
    });
  });
});

describe('buildTerminalErrorCopyText', () => {
  it('joins session id, title, message and the untranslated original', () => {
    expect(
      buildTerminalErrorCopyText({
        sessionId: 'sess-1',
        title: 'Not found',
        message: 'This item was removed.',
        detail: 'HTTP 404',
      })
    ).toBe('sess-1\nNot found\nThis item was removed.\nHTTP 404');
  });

  it('omits empty parts', () => {
    expect(
      buildTerminalErrorCopyText({
        sessionId: 'sess-1',
        title: '',
        message: 'This item was removed.',
      })
    ).toBe('sess-1\nThis item was removed.');
  });

  it('does not repeat a detail that is already the message', () => {
    expect(
      buildTerminalErrorCopyText({
        sessionId: 'sess-1',
        title: 'Title',
        message: 'Same',
        detail: 'Same',
      })
    ).toBe('sess-1\nTitle\nSame');
  });
});

describe('sessionStatusErrorMessage', () => {
  it('shows the workspace Stop retry prompt without replacing the composer', () => {
    const message = 'Could not stop workspace preparation. Try Stop again.';
    const indicator = { type: 'error', message };
    expect(sessionStatusErrorMessage(indicator)).toBe(message);
    expect(
      resolveSessionTerminalError({
        error: null,
        statusIndicator: indicator,
        messageCount: 0,
        hasFailedPreparation: false,
      })
    ).toBeNull();
  });

  it.each([
    ['simulated error', 'The response failed.'],
    ['Unauthorized: Unauthorized', 'The response failed.'],
    [
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
      'Not enough credits for this request. Add credits and try again.',
    ],
    // The DO's safe projection is the producer for a real credits failure; it
    // writes the phrase lowercase.
    [
      'Assistant request failed: insufficient credits',
      'Not enough credits for this request. Add credits and try again.',
    ],
    // Both SDK status strings for a failed delivery reach the delivery copy:
    // session-manager's exhaustion indicator and the cloud status written for
    // `cloud.message.failed` (also the normalizer's fallback).
    ['Message failed to deliver', 'Message not sent'],
    ['Message delivery failed', 'Message not sent'],
  ] as const)('maps %s to typed copy', (raw, expected) => {
    expect(sessionStatusErrorMessage({ message: raw })).toBe(expected);
  });

  // The SDK codes the fixed copy it writes itself, so the app renders its own
  // catalog line for the code instead of the SDK's English message. Every code
  // is covered so a new code cannot silently lose its copy.
  it.each([
    ['agent-connection-lost', 'Agent connection lost', 'Connection lost'],
    ['session-stopped', 'Session stopped', 'Session stopped'],
    ['session-terminated', 'Session terminated', 'The response failed.'],
    ['failed-to-stop-execution', 'Failed to stop execution', 'Failed to stop execution'],
    ['message-delivery-failed', 'Message failed to deliver', 'Message not sent'],
    ['commit-failed', 'Commit failed', 'Commit failed'],
    [
      'not-authorized',
      'You are not authorized to use the Cloud Agent.',
      "You don't have permission to view this.",
    ],
    [
      'insufficient-credits',
      'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
      'Not enough credits for this request. Add credits and try again.',
    ],
    [
      'previous-task-in-progress',
      'Previous task is still finishing up. Please wait a moment.',
      'The previous task is still finishing. Please wait a moment.',
    ],
    [
      'selected-model-unavailable',
      'Selected model is unavailable for Cloud Agent.',
      "This model isn't available for Cloud Agent. Choose another model and try again.",
    ],
    [
      'service-unavailable',
      'Service is unavailable right now.',
      'The service is unavailable right now. Please try again.',
    ],
    [
      'service-temporarily-unavailable',
      'Service is temporarily unavailable.',
      'The service is unavailable right now. Please try again.',
    ],
    ['connection-lost', 'Connection lost.', 'Connection trouble. Please retry in a moment.'],
    ['connection-failed', 'Connection failed.', 'Connection trouble. Please retry in a moment.'],
    ['generic-error', 'Something went wrong.', 'Connection trouble. Please retry in a moment.'],
    [
      'child-session-not-found',
      'This session is no longer available.',
      'This item may have been removed or is no longer available.',
    ],
  ] as const)('renders catalog copy for the %s code', (code, message, expected) => {
    expect(sessionStatusErrorMessage({ message, code })).toBe(expected);
  });

  // A message the SDK forwards without a code keeps the classifier's answer:
  // the same strings the SDK used to write itself are no longer special-cased.
  it.each([
    ['Agent connection lost', 'The response failed.'],
    ['Session terminated', 'The response failed.'],
    ['Failed to stop execution', 'The response failed.'],
    ['Message failed to deliver', 'Message not sent'],
  ] as const)('keeps the code-less fallback for %s', (raw, expected) => {
    expect(sessionStatusErrorMessage({ message: raw })).toBe(expected);
  });

  // The Durable Object's safe failure projection is the reader's copy too
  // (services/cloud-agent-next/src/session/safe-failure-projection.ts, and the
  // assistant failures it re-exports from src/shared/assistant-failure.ts).
  // None match a classifier rule, so each must pass through unchanged instead
  // of collapsing to the assistant-failure line.
  it.each([
    ['Workspace setup failed'],
    ['Repository authentication failed'],
    [
      "GitHub refused the repository operation because the organization has an IP allow list and this container's address is not on it. Start the session on AWS compute, whose fixed egress address can be added to the allow list.",
    ],
    [
      'GitHub repository authentication failed. Check that the GitHub App is installed and has access to this repository.',
    ],
    ['Could not connect to the sandbox'],
    ['No model was selected'],
    ['Agent wrapper disconnected'],
    ['Assistant request failed: model not found'],
    ['Assistant request was rate limited'],
    ['Your provider rejected the request. Check your provider account and settings.'],
    ['[BYOK] Your provider rejected the request. Check your provider account and settings.'],
    ['Session metadata is unavailable'],
    ['Commit failed'],
    ['Kilo was not responding and was restarted'],
    ['The turn made no progress'],
    ['The turn did not complete'],
    ['Sandbox billing or capacity verification is unavailable. Try again shortly.'],
    ['Concurrent container limit reached. Stop an existing container before starting another.'],
    ['Container limit reached. Stop an existing container before starting another.'],
    ['Sandbox billing is unavailable'],
    [
      'Container limit reached (20 per personal account or 50 per organization). Stop an existing container before starting another.',
    ],
    ['Assistant provider connection was lost'],
    ['Assistant gateway was temporarily unavailable'],
    ['The ChatGPT usage limit was reached; check usage in ChatGPT settings'],
    ['The usage limit for this account is reached. Try again later'],
    ['The organization for this session is not available to this account'],
    ['The Kilo model catalog could not be loaded'],
    ['The Kilo model catalog could not be loaded (network error)'],
    ['The Kilo model catalog could not be loaded (unreadable response)'],
    ['The Kilo model catalog could not be loaded (HTTP error)'],
    ['The Kilo model catalog could not be loaded (HTTP 404)'],
    ['[BYOK] The Kilo model catalog could not be loaded (network error)'],
    ['[BYOK] Assistant request timed out'],
    ['[BYOK] Assistant request was rate limited'],
    ['[BYOK] The message was interrupted by the user'],
    ['Reading the repository commit timed out'],
    ['Base branch has not been pushed'],
    ['Runtime download was not authorized'],
    ['The compute connection is no longer available'],
    [
      'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.',
    ],
    // A bounded workspace failure appends its own detail to the projection.
    ['Workspace setup failed: Devcontainer workspace preparation failed'],
    ['Execution stopped because it made no progress. You can continue in this chat.'],
    ['Execution stopped because it reached its time limit. You can continue in this chat.'],
    ['Execution stopped because the agent restarted. You can continue in this chat.'],
    [
      'Execution stopped because Kilo was not responding and was restarted. You can continue in this chat.',
    ],
    [
      'Execution stopped while the model request kept retrying: Assistant request was rate limited. You can continue in this chat.',
    ],
    [
      'Execution stopped while the model request kept retrying: Your provider rejected the request. Check your provider account and settings.. You can continue in this chat.',
    ],
    [
      'Execution stopped while the model request kept retrying: The Kilo model catalog could not be loaded (HTTP 404). You can continue in this chat.',
    ],
    ['Agent "foreman" was not found in the repository or profile'],
    ['[BYOK] Agent "foreman" was not found in the repository or profile'],
  ] as const)('shows the safe projection copy for %s', raw => {
    expect(sessionStatusErrorMessage({ message: raw })).toBe(raw);
  });

  it('never returns the raw provider text', () => {
    const raw = 'Service Unavailable: The service is temporarily unavailable.';
    expect(sessionStatusErrorMessage({ message: raw })).not.toContain('Service Unavailable');
  });

  it.each([
    '[BYOK] Synthetic provider response poison-text',
    'Your provider rejected the request. Check your provider account and settings.: poison-text',
    '[BYOK] Your provider rejected the request. Check your provider account and settings.: poison-text',
    '[BYOK] Assistant request timed out: poison-text',
    'The Kilo model catalog could not be loaded (network error): poison-text',
    '[BYOK] The Kilo model catalog could not be loaded (HTTP 404) extra',
    'Execution stopped because it made no progress. You can continue in this chat. extra',
    'Execution stopped while the model request kept retrying: Rate limit exceeded. You can continue in this chat.',
    'Execution stopped while the model request kept retrying: Assistant request was rate limited: poison. You can continue in this chat.',
    'Agent not found: "foreman". Available agents: private-agent-name',
    'Agent "fore_man" was not found in the repository or profile',
    'Agent "foreman" was not found in the repository or profile: poison-text',
    `[BYOK] Agent "${'a'.repeat(51)}" was not found in the repository or profile`,
  ])('does not admit arbitrary provider text as safe BYOK copy: %s', message => {
    expect(sessionStatusErrorMessage({ message })).toBe('The response failed.');
  });
});

function assistantFailure(detail: string | null): MessageFailure {
  return {
    kind: 'assistant',
    side: 'assistant',
    error: true,
    titleKey: 'agentChat.messageFailure.assistantTitle',
    title: 'Response failed',
    detailKey: null,
    detail,
    copyDetail: '',
    canRetry: true,
    canAddCredits: false,
    canCopy: false,
  };
}

describe('statusIndicatorDuplicatesMessageFailure', () => {
  const deliveryFailure: MessageFailure = {
    kind: 'delivery',
    side: 'user',
    error: true,
    titleKey: 'agentChat.messageFailure.deliveryTitle',
    title: 'Message not sent',
    detailKey: 'agentChat.messageFailure.deliveryExhausted',
    detail: 'We could not deliver this message after several attempts.',
    copyDetail: 'Unauthorized: Unauthorized',
    canRetry: true,
    canAddCredits: false,
    canCopy: true,
  };

  // An agent-execution delivery failure renders the assistant-failure title
  // (message-failure-state.ts), so the status line must not state the same
  // failure a second time in any of its copies.
  const executionFailure: MessageFailure = {
    kind: 'delivery',
    side: 'assistant',
    error: true,
    titleKey: 'agentChat.messageFailure.assistantTitle',
    title: 'Response failed',
    detailKey: 'agentChat.messageFailure.deliveryExecution',
    detail: 'The agent could not run this message.',
    copyDetail: 'Message delivery failed',
    canRetry: true,
    canAddCredits: false,
    canCopy: true,
  };

  it('suppresses the credits line a credits failure row already carries', () => {
    const failure: MessageFailure = {
      kind: 'assistant',
      side: 'assistant',
      error: true,
      titleKey: 'agentChat.messageFailure.assistantTitle',
      title: 'Response failed',
      detailKey: 'agentChat.messageFailure.assistantCreditsRefusal',
      detail: i18n.t('agentChat.messageFailure.assistantCreditsRefusal'),
      copyDetail: '',
      canRetry: false,
      canAddCredits: true,
      canCopy: false,
    };
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'Assistant request failed: insufficient credits' },
        failure,
      })
    ).toBe(true);
  });

  it('suppresses an unclassified session error the last row already states', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'simulated error' },
        failure: assistantFailure(null),
      })
    ).toBe(true);
  });

  it.each([
    'Your provider rejected the request. Check your provider account and settings.',
    '[BYOK] Your provider rejected the request. Check your provider account and settings.',
  ])('keeps actionable BYOK guidance visible: %s', message => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message },
        failure: assistantFailure(null),
      })
    ).toBe(false);
  });

  it('suppresses the delivery line the last row already states', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'Message failed to deliver' },
        failure: deliveryFailure,
      })
    ).toBe(true);
  });

  it('suppresses the generic line when the last row is a failed delivery', () => {
    // A failed delivery row states the failure and carries Retry/Copy; an
    // unclassified status error resolves to the same generic assistant line,
    // so the footer must not restate it above the composer.
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'simulated error' },
        failure: deliveryFailure,
      })
    ).toBe(true);
  });

  it('keeps a classified line the delivery row does not carry', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: {
          type: 'error',
          message: 'Assistant request failed: insufficient credits',
        },
        failure: deliveryFailure,
      })
    ).toBe(false);
  });

  it('suppresses the generic assistant line the row states in its delivery title', () => {
    // An agent-execution delivery failure renders the assistant-failure title
    // (message-failure-state.ts), so the unclassified status line would be the
    // same failure stated a second time.
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'simulated error' },
        failure: executionFailure,
      })
    ).toBe(true);
  });

  it('suppresses the SDK delivery line the agent-execution row states as a response failure', () => {
    // `normalizer.ts` writes `Message delivery failed` as the status indicator
    // for an execution failure with no error text, while the row renders the
    // assistant-failure title. The footer's delivery line would restate
    // the same failed run.
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'Message delivery failed' },
        failure: executionFailure,
      })
    ).toBe(true);
  });

  it('keeps a classified line the row does not carry', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: {
          type: 'error',
          message: 'Assistant request failed: insufficient credits',
        },
        failure: assistantFailure(null),
      })
    ).toBe(false);
  });

  it('keeps the line when the row renders no failure footer', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'error', message: 'simulated error' },
        failure: null,
      })
    ).toBe(false);
  });

  it('keeps a non-error indicator', () => {
    expect(
      statusIndicatorDuplicatesMessageFailure({
        indicator: { type: 'progress', message: 'Setting up environment…' },
        failure: assistantFailure(null),
      })
    ).toBe(false);
  });

  it('still suppresses the same failure after an in-place language switch', async () => {
    // `failure` is built inside a memo keyed on the message arrays, so an
    // in-place LTR-to-LTR language switch (apply-language.ts) re-renders the
    // screen without rebuilding it. The check must compare catalog keys, not
    // the memoized copy, or the footer line reappears in the new language.
    const failure = assistantFailure(null);
    await i18n.changeLanguage('it');
    try {
      expect(
        statusIndicatorDuplicatesMessageFailure({
          indicator: { type: 'error', message: 'simulated error' },
          failure,
        })
      ).toBe(true);
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
