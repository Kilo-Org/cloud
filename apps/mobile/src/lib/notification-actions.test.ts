/* eslint-disable max-lines -- one suite pins every action outcome, category shape, and tap fallback */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Notifications from 'expo-notifications';

import {
  NEEDS_INPUT_ACTION_IDS,
  needsInputCategoryDescriptors,
} from '@kilocode/notifications/schemas';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { beginAuthenticatedOwner } from '@/lib/context-scope';
import {
  _resetDeepLinkLaunchForTests,
  _setSecureStoreForTests,
  consumePendingDeepLink,
  getPendingDeepLinkSnapshot,
  restorePersistedPendingDeepLink,
  setCurrentDeepLinkUserId,
  setPendingDeepLink,
} from './deep-link-launch';
import {
  handleNeedsInputNotificationResponse,
  isNeedsInputActionIdentifier,
  registerNeedsInputCategories,
} from './notification-actions';
import { applyNeedsInputNotifications } from './needs-input-notification';
import {
  clearNeedsInputPresentationState,
  getPostedNeedsInputEntry,
  notificationIdentifierForSession,
  retireNeedsInputReplyResult,
} from './needs-input-presentation';
import { PENDING_DEEP_LINK_KEY } from './storage-keys';

const mocks = vi.hoisted(() => ({
  setNotificationCategoryAsync: vi.fn(),
  scheduleNotificationAsync: vi.fn(),
  dismissNotificationAsync: vi.fn(),
  getPresentedNotificationsAsync: vi.fn(),
  clearLastNotificationResponse: vi.fn(),
  runNeedsInputInteraction: vi.fn(),
  refreshGlanceableSurfacesFromTray: vi.fn(),
  rememberNeedsInputReplyDraft: vi.fn(),
  captureException: vi.fn(),
  isDeviceLocked: vi.fn(() => false),
}));

vi.mock('expo-notifications', () => ({
  setNotificationCategoryAsync: mocks.setNotificationCategoryAsync,
  scheduleNotificationAsync: mocks.scheduleNotificationAsync,
  dismissNotificationAsync: mocks.dismissNotificationAsync,
  getPresentedNotificationsAsync: mocks.getPresentedNotificationsAsync,
  clearLastNotificationResponse: mocks.clearLastNotificationResponse,
}));

// The s4 entry point builds the real mobile session manager (RN / tRPC graph),
// so the suite stubs the module the lazy dynamic import resolves to.
vi.mock('./notification-action-interaction', () => ({
  runNeedsInputInteraction: mocks.runNeedsInputInteraction,
}));

// The glanceable republish reaches the same RN / tRPC graph; stub the module
// its lazy dynamic import resolves to.
vi.mock('./glanceable/approve-front-agent', () => ({
  refreshGlanceableSurfacesFromTray: mocks.refreshGlanceableSurfacesFromTray,
}));

// The draft slot is process memory the composer reads on arrival; the suite
// records the handoff and needs no real slot. Every export is listed so the
// whole module graph resolves.
vi.mock('@/lib/needs-input-reply-draft', () => ({
  rememberNeedsInputReplyDraft: mocks.rememberNeedsInputReplyDraft,
  takeNeedsInputReplyDraft: vi.fn(() => null),
  clearNeedsInputReplyDraft: vi.fn(),
  _resetNeedsInputReplyDraftForTests: vi.fn(),
}));

vi.mock('@sentry/react-native', () => ({
  captureException: mocks.captureException,
}));

vi.mock('@/glanceable-android/live-update', () => ({
  isDeviceLocked: mocks.isDeviceLocked,
}));

type RaiseData = {
  type: 'cloud_agent_session';
  cliSessionId: string;
  category: 'attention';
  attentionKind: 'permission' | 'question';
  raiseId?: string;
  prUrl?: string;
  organizationId?: string;
  answerDraft?: string;
};

function raiseData(overrides: Partial<RaiseData> = {}): RaiseData {
  return {
    type: 'cloud_agent_session',
    cliSessionId: 'ses_1',
    category: 'attention',
    attentionKind: 'permission',
    ...overrides,
  };
}

type ResponseInput = {
  actionIdentifier?: string;
  identifier?: string;
  title?: string | null;
  data?: unknown;
  categoryIdentifier?: string | null;
  userText?: string;
};

function raiseResponse(input: ResponseInput = {}): Notifications.NotificationResponse {
  const {
    data = raiseData(),
    identifier = notificationIdentifierForSession('ses_1'),
    title = 'Fix the bug',
    ...rest
  } = input;
  // An OS-shaped fixture: the cast documents the OS shape the fixture stubs
  // (partial Notification fields, a bare payload as data).
  const response = {
    actionIdentifier: NEEDS_INPUT_ACTION_IDS.approve,
    notification: {
      request: {
        identifier,
        content: {
          title,
          data: data as Record<string, unknown>,
          categoryIdentifier: 'kilo-needs-input:permission',
        },
      },
    },
    ...rest,
  };
  return response as Notifications.NotificationResponse;
}

beforeEach(() => {
  setSignOutActive(false);
  bumpAuthEpoch();
  beginAuthenticatedOwner();
  clearNeedsInputPresentationState();
  _resetDeepLinkLaunchForTests();
  _setSecureStoreForTests({
    setItemAsync: vi.fn().mockResolvedValue(undefined),
    deleteItemAsync: vi.fn().mockResolvedValue(undefined),
    getItemAsync: vi.fn().mockResolvedValue(null),
  });
  mocks.setNotificationCategoryAsync.mockReset().mockResolvedValue(undefined);
  mocks.scheduleNotificationAsync.mockReset().mockResolvedValue(undefined);
  mocks.dismissNotificationAsync.mockReset().mockResolvedValue(undefined);
  // The default models a tray with nothing presented; a suite that expects the
  // OS to still show the acted-on notification sets its own list.
  mocks.getPresentedNotificationsAsync.mockReset().mockResolvedValue([]);
  mocks.clearLastNotificationResponse.mockReset();
  mocks.runNeedsInputInteraction.mockReset();
  mocks.refreshGlanceableSurfacesFromTray.mockReset().mockResolvedValue(undefined);
  mocks.rememberNeedsInputReplyDraft.mockReset();
  mocks.captureException.mockReset();
  mocks.isDeviceLocked.mockReset().mockReturnValue(false);
});

describe('registerNeedsInputCategories', () => {
  it('registers one category per descriptor with its exact id and ordered actions', async () => {
    await registerNeedsInputCategories();

    const descriptors = needsInputCategoryDescriptors();
    const calls = mocks.setNotificationCategoryAsync.mock.calls as unknown as [
      string,
      Notifications.NotificationAction[],
    ][];
    expect(calls).toHaveLength(descriptors.length);
    for (let index = 0; index < descriptors.length; index += 1) {
      const descriptor = descriptors[index];
      const call = calls[index];
      expect(call?.[0]).toBe(descriptor?.id);
      expect(call?.[1].map(action => action.identifier)).toEqual([
        ...(descriptor?.actionIds ?? []),
      ]);
      for (const action of call?.[1] ?? []) {
        expect(typeof action.buttonTitle).toBe('string');
        expect(typeof action.options?.opensAppToForeground).toBe('boolean');
      }
    }
  });

  it('labels the buttons from the catalog and keeps answer actions headless', async () => {
    await registerNeedsInputCategories();

    // The unknown-pr category carries every button shape in registry order.
    expect(mocks.setNotificationCategoryAsync).toHaveBeenCalledWith('kilo-needs-input:unknown-pr', [
      {
        identifier: NEEDS_INPUT_ACTION_IDS.approve,
        buttonTitle: 'Approve',
        options: { opensAppToForeground: false, isAuthenticationRequired: true },
      },
      {
        identifier: NEEDS_INPUT_ACTION_IDS.reply,
        buttonTitle: 'Reply',
        textInput: {
          submitButtonTitle: 'Send message',
          placeholder: 'Type your own answer…',
        },
        options: { opensAppToForeground: false, isAuthenticationRequired: true },
      },
      {
        identifier: NEEDS_INPUT_ACTION_IDS.openSession,
        buttonTitle: 'Open session',
        options: { opensAppToForeground: true },
      },
      {
        identifier: NEEDS_INPUT_ACTION_IDS.openPr,
        buttonTitle: 'Open pull request',
        options: { opensAppToForeground: true },
      },
    ]);
    // A question category offers no Approve button; a permission one no text field.
    expect(mocks.setNotificationCategoryAsync).toHaveBeenCalledWith('kilo-needs-input:question', [
      expect.objectContaining({ identifier: NEEDS_INPUT_ACTION_IDS.reply }),
      expect.not.objectContaining({ identifier: NEEDS_INPUT_ACTION_IDS.approve }),
    ]);
    expect(mocks.setNotificationCategoryAsync).toHaveBeenCalledWith('kilo-needs-input:permission', [
      expect.not.objectContaining({ identifier: NEEDS_INPUT_ACTION_IDS.reply }),
      expect.not.objectContaining({ textInput: expect.anything() }),
    ]);
  });

  it('swallows a per-category failure and still registers the remaining categories', async () => {
    mocks.setNotificationCategoryAsync.mockRejectedValueOnce(new Error('category failed'));

    await expect(registerNeedsInputCategories()).resolves.toBeUndefined();

    expect(mocks.setNotificationCategoryAsync).toHaveBeenCalledTimes(
      needsInputCategoryDescriptors().length
    );
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          'error.operation': 'register_needs_input_category',
          'notification.category': 'kilo-needs-input:question',
        }),
      })
    );
  });
});

describe('isNeedsInputActionIdentifier', () => {
  it('recognizes the four shared action ids and nothing else', () => {
    for (const actionId of Object.values(NEEDS_INPUT_ACTION_IDS)) {
      expect(isNeedsInputActionIdentifier(actionId)).toBe(true);
    }
    expect(isNeedsInputActionIdentifier('expo.modules.notifications.actions.DEFAULT')).toBe(false);
  });
});

describe('handleNeedsInputNotificationResponse — last response', () => {
  it.each(Object.values(NEEDS_INPUT_ACTION_IDS))(
    'clears the last notification response for %s so a later cold start cannot re-dispatch it',
    async actionIdentifier => {
      mocks.runNeedsInputInteraction.mockResolvedValue('ok');

      await handleNeedsInputNotificationResponse(raiseResponse({ actionIdentifier }), {
        runInteraction: mocks.runNeedsInputInteraction,
      });

      expect(mocks.clearLastNotificationResponse).toHaveBeenCalled();
    }
  );
});

describe('handleNeedsInputNotificationResponse — approve and reply', () => {
  it.each([NEEDS_INPUT_ACTION_IDS.approve, NEEDS_INPUT_ACTION_IDS.reply])(
    'refuses to run %s while the device is locked',
    async actionIdentifier => {
      const finishHandlingResponse = vi.fn<(key: string) => void>();

      const handled = await handleNeedsInputNotificationResponse(
        raiseResponse({ actionIdentifier, userText: 'ship it' }),
        {
          runInteraction: mocks.runNeedsInputInteraction,
          isDeviceLocked: () => true,
          finishHandlingResponse,
        }
      );

      expect(handled).toBe(true);
      expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
      expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
      expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
      expect(mocks.clearLastNotificationResponse).toHaveBeenCalled();
      expect(finishHandlingResponse).toHaveBeenCalledWith(`needs-input:ses_1:${actionIdentifier}`);
    }
  );

  it('runs the answer when the device is unlocked', async () => {
    mocks.isDeviceLocked.mockReturnValue(false);
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    const handled = await handleNeedsInputNotificationResponse(raiseResponse());

    expect(handled).toBe(true);
    expect(mocks.isDeviceLocked).toHaveBeenCalled();
    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'approve',
    });
  });

  it('drops a newer raise row when a stale raise is answered', async () => {
    const newer = {
      sessionId: 'ses_1',
      title: 'Newer raise',
      kind: 'permission',
      raiseId: 'raise-2',
      prUrl: null,
      organizationId: null,
      previews: 'generic',
    } as const;
    await applyNeedsInputNotifications({ publish: [newer], dismiss: [], updates: [] });
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      raiseResponse({ identifier: 'fcm-remote-old', data: raiseData({ raiseId: 'raise-1' }) }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(getPostedNeedsInputEntry('ses_1')).toBeUndefined();
  });

  it('runs the approve interaction headless and replaces with the confirmation', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    const handled = await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(handled).toBe(true);
    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'approve',
    });
    // A quiet confirmation of the user's own action: no break-through field.
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: 'Request approved',
        data: raiseData(),
        sound: false,
      },
      trigger: { channelId: 'needs-input' },
    });
    // Replacing under the acted-on identifier is a native replace, not a pair.
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
  });

  it('sends the typed text as the reply and replaces with the sent confirmation', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'reply',
      text: 'ship it',
    });
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ body: 'Reply sent' }),
      })
    );
  });

  it('replaces with the failed body and keeps the actions for a retryable outcome', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: "Couldn't answer. Tap again to retry.",
        data: raiseData(),
        sound: false,
        categoryIdentifier: 'kilo-needs-input:permission',
        interruptionLevel: 'timeSensitive',
      },
      trigger: { channelId: 'needs-input' },
    });
  });

  it('replaces with the unavailable body and drops the buttons when the raise is gone', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('unavailable');

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: 'This request is no longer waiting.',
        data: raiseData(),
        sound: false,
      },
      trigger: { channelId: 'needs-input' },
    });
  });

  it('replaces with the empty-answer body and keeps the actions when nothing was sent', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('empty');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: '   ',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: 'Add an answer, then send.',
        data: raiseData(),
        sound: false,
        categoryIdentifier: 'kilo-needs-input:permission',
      },
      trigger: { channelId: 'needs-input' },
    });
    // A non-answer must not break through Focus, and the raise is still open.
    expect(mocks.refreshGlanceableSurfacesFromTray).not.toHaveBeenCalled();
  });

  it('replaces with the locked body and keeps the actions when App Lock is enabled', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('locked');
    const refreshGlanceableSurfaces = vi.fn().mockResolvedValue(undefined);

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: 'Open Kilo to unlock and answer.',
        data: raiseData(),
        sound: false,
        categoryIdentifier: 'kilo-needs-input:permission',
      },
      trigger: { channelId: 'needs-input' },
    });
    expect(refreshGlanceableSurfaces).not.toHaveBeenCalled();
  });

  it('keeps a locked reply draft in the replacement notification', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('locked');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          body: 'Open Kilo to unlock and answer.',
          data: raiseData({ answerDraft: 'ship it' }),
          categoryIdentifier: 'kilo-needs-input:permission',
        }),
      })
    );
  });

  it('keeps the typed reply in the failed result payload and out of its body', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith({
      identifier: 'needs-input:ses_1',
      content: {
        title: 'Fix the bug',
        body: "Couldn't answer. Tap again to retry.",
        data: raiseData({ answerDraft: 'ship it' }),
        sound: false,
        categoryIdentifier: 'kilo-needs-input:permission',
        interruptionLevel: 'timeSensitive',
      },
      trigger: { channelId: 'needs-input' },
    });
    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { body: string } },
    ];
    expect(request.content.body).not.toContain('ship it');
  });

  it('posts no reply draft for a failed approve', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: RaiseData } },
    ];
    expect(request.content.data).toEqual(raiseData());
  });

  // The failure result is the notification the next tap reads, so its payload
  // carries the answer. A later result for the same raise must not inherit it:
  // a sent answer, or a raise proven gone, would otherwise carry text nobody
  // asked for into a card that has nothing to answer.
  it("drops an earlier attempt's draft from a result that is not a failure", async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('unavailable');

    const response = raiseResponse({
      actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
      userText: 'ship it',
    });
    response.notification.request.content.data = raiseData({ answerDraft: 'an older answer' });

    await handleNeedsInputNotificationResponse(response, {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: RaiseData } },
    ];
    expect(request.content.data).toEqual(raiseData());
    expect('answerDraft' in request.content.data).toBe(false);
  });

  it('posts no reply draft once the answer was sent', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: RaiseData } },
    ];
    expect(request.content.data).toEqual(raiseData());
  });

  it('caps the reply draft at the length the payload admits', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    const long = 'a'.repeat(2500);

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: long,
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { data: RaiseData } },
    ];
    expect(request.content.data.answerDraft).toBe('a'.repeat(2000));
  });

  it('resolves the runner through the lazy entry-point load when deps omit it', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse());

    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'approve',
    });
  });

  it('resolves the glanceable republish through its lazy load when deps omit it', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.refreshGlanceableSurfacesFromTray).toHaveBeenCalledTimes(1);
  });

  it('republishes the glanceable surfaces when the answer ends the raise', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    const refreshGlanceableSurfaces = vi.fn().mockResolvedValue(undefined);

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    expect(refreshGlanceableSurfaces).toHaveBeenCalledTimes(1);
  });

  it('republishes the glanceable surfaces when the raise was already gone', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('unavailable');
    const refreshGlanceableSurfaces = vi.fn().mockResolvedValue(undefined);

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    expect(refreshGlanceableSurfaces).toHaveBeenCalledTimes(1);
  });

  it('leaves the glanceable surfaces alone while a retryable failure keeps the raise', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    const refreshGlanceableSurfaces = vi.fn().mockResolvedValue(undefined);

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    expect(refreshGlanceableSurfaces).not.toHaveBeenCalled();
  });

  it('keeps the confirmation when the glanceable republish fails', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    const refreshGlanceableSurfaces = vi.fn().mockRejectedValue(new Error('tray down'));

    const handled = await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    expect(handled).toBe(true);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ body: 'Request approved' }),
      })
    );
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          'error.operation': 'needs_input_action_glanceable_refresh',
        }),
      })
    );
  });

  it('treats a thrown interaction as retryable and reports it', async () => {
    mocks.runNeedsInputInteraction.mockRejectedValue(new Error('transport dead'));

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({
          body: "Couldn't answer. Tap again to retry.",
          categoryIdentifier: 'kilo-needs-input:permission',
        }),
      })
    );
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_run_interaction' }),
      })
    );
  });

  it('dismisses the acted-on server push and posts the result under the session identifier', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse({ identifier: 'fcm-remote-1' }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'needs-input:ses_1' })
    );
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('fcm-remote-1');
  });

  it('keeps the acted-on raise when an Approve result cannot be published', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));

    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({ identifier: 'fcm-remote-1' }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    // Approve targets the session identifier, so the only other name the
    // replacement carries is the push the user just tapped: the new rule leaves
    // both alone, and the raise stays the sole carrier of the outcome and its
    // retry actions.
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
  });

  it('dismisses only the session raise when an inline reply result cannot be published', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));
    // Android keeps the replied notification on screen, so the push is the retry carrier.
    mocks.getPresentedNotificationsAsync.mockResolvedValue([
      { request: { identifier: 'fcm-remote-1' } },
    ]);

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        identifier: 'fcm-remote-1',
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    // The result would have replaced the app-owned session raise under the
    // push's identifier; with no result posted, the session notification is the
    // duplicate that goes, while the replied push survives as the retry
    // carrier the user acts on again.
    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['needs-input:ses_1']]);
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
  });

  it('does not record a reply result for an inline reply whose post failed', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));
    // Android keeps the replied notification on screen, so the push is the retry carrier.
    mocks.getPresentedNotificationsAsync.mockResolvedValue([
      { request: { identifier: 'fcm-remote-1' } },
    ]);
    const report = vi.fn<(error: unknown) => void>();

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        identifier: 'fcm-remote-1',
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['needs-input:ses_1']]);
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
    // The reply-result record drives the session plan's retirement, and it
    // describes a result that exists: a failed post must not leave the plan
    // dismissing the push the user retries on.
    await retireNeedsInputReplyResult('ses_1', report);
    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['needs-input:ses_1']]);
    expect(report).not.toHaveBeenCalled();
  });

  it('keeps the session raise when the replied push is already gone, as iOS removes it', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));
    // iOS removes a replied notification itself, so the session raise is all that is left.
    mocks.getPresentedNotificationsAsync.mockResolvedValue([]);

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        identifier: 'fcm-remote-1',
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    // Dismissing the session raise here would empty the tray with no result and
    // no retry carrier to show for the failed post.
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
  });

  it('keeps the session raise when the presented list cannot be read', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));
    mocks.getPresentedNotificationsAsync.mockRejectedValue(new Error('tray unavailable'));

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        identifier: 'fcm-remote-1',
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    // The tray confirms nothing, so both notifications stay: one duplicate beats
    // clearing the only carrier left.
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
  });

  it('keeps the acted-on raise but still republishes when an answered raise fails to publish', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    mocks.scheduleNotificationAsync.mockRejectedValue(new Error('native scheduler unavailable'));
    const refreshGlanceableSurfaces = vi.fn().mockResolvedValue(undefined);

    await handleNeedsInputNotificationResponse(raiseResponse({ identifier: 'fcm-remote-1' }), {
      runInteraction: mocks.runNeedsInputInteraction,
      refreshGlanceableSurfaces,
    });

    // The post never landed, so the acted-on push is the only thing on screen.
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
    // The raise was still answered, so the surfaces that count tray rows catch up.
    expect(refreshGlanceableSurfaces).toHaveBeenCalledTimes(1);
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ 'error.operation': 'needs_input_action_publish' }),
      })
    );
  });

  it('replaces an inline reply in place, because Android keeps it for the reply', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        identifier: 'fcm-remote-1',
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        identifier: 'fcm-remote-1',
        content: expect.objectContaining({ body: 'Reply sent' }),
      })
    );
    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['needs-input:ses_1']]);
    // The result is outside the session's identifier, so the plan's retirement reaches it.
    await retireNeedsInputReplyResult('ses_1', vi.fn<(error: unknown) => void>());
    expect(mocks.dismissNotificationAsync).toHaveBeenLastCalledWith('fcm-remote-1');
  });

  it('keeps the session identifier for an Approve, and records no reply result', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse({ identifier: 'fcm-remote-2' }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'needs-input:ses_1' })
    );
    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['fcm-remote-2']]);
    await retireNeedsInputReplyResult('ses_1', vi.fn<(error: unknown) => void>());
    expect(mocks.dismissNotificationAsync.mock.calls).toEqual([['fcm-remote-2']]);
  });

  it('uses the attention title when the response notification has no title', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse({ title: null }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Agent needs you' }),
      })
    );
  });

  it('posts the shared generic title on the result under generic previews', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    // The result follows the current choice even when the acted-on notification
    // was produced under a different one.
    await handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
      readPreviews: () => 'generic',
    });

    const [request] = mocks.scheduleNotificationAsync.mock.calls[0] as [
      { content: { title: string; body: string } },
    ];
    expect(request.content.title).toBe('Kilo');
    expect(request.content.body).toBe('Request approved');
  });

  it('keeps the session title on the result when the user chose full previews', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
      readPreviews: () => 'full',
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.objectContaining({ title: 'Fix the bug' }) })
    );
  });

  it('passes the acted-on title through a headless answer with no preference source', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    // The app was closed, so no preference is reachable: the acted-on
    // notification was posted under the choice at that moment, and the result
    // adds nothing it had not already shown.
    await handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.objectContaining({ title: 'Fix the bug' }) })
    );
  });

  it('dismisses an answer action whose notification carries no session', async () => {
    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({
        data: { type: 'agent_briefing', url: '/agent-briefing' },
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('needs-input:ses_1');
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
  });

  it('parses a headless JSON-string data envelope before dispatching', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      raiseResponse({ data: JSON.stringify(raiseData()) }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'approve',
    });
  });

  it('dismisses an answer action whose headless envelope is unparseable JSON', async () => {
    await handleNeedsInputNotificationResponse(raiseResponse({ data: '{not json' }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('needs-input:ses_1');
  });
});

describe('handleNeedsInputNotificationResponse — Android headless payload', () => {
  type HeadlessResponseInput = {
    actionIdentifier?: string;
    identifier?: string;
    title?: string | null;
    dataString?: string;
    categoryIdentifier?: string | null;
    userText?: string;
  };

  /**
   * The raw serialized response the Android headless (app-closed) task hands
   * over: Expo's JS mapper never runs on that path, so the Expo push body
   * stays at `content.dataString` — a sibling of `data`, which is absent —
   * exactly as `NotificationSerializer.toBundle` builds it natively.
   */
  function headlessRaiseResponse(
    input: HeadlessResponseInput = {}
  ): Notifications.NotificationResponse {
    const {
      dataString = JSON.stringify(raiseData()),
      identifier = notificationIdentifierForSession('ses_1'),
      title = 'Fix the bug',
      ...rest
    } = input;
    // An OS-shaped fixture: the cast documents the OS shape the fixture stubs
    // (the raw headless bundle, where `dataString` sits beside `data` — a
    // field expo-notifications' own JS types omit, hence the unknown hop).
    const response = {
      actionIdentifier: NEEDS_INPUT_ACTION_IDS.approve,
      notification: {
        date: Date.now(),
        request: {
          identifier,
          content: {
            title,
            dataString,
            categoryIdentifier: 'kilo-needs-input:permission',
          },
        },
      },
      ...rest,
    };
    return response as unknown as Notifications.NotificationResponse;
  }

  it('runs the approve interaction from the unmapped dataString sibling payload', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    const handled = await handleNeedsInputNotificationResponse(headlessRaiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(handled).toBe(true);
    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'approve',
    });
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ body: 'Request approved' }),
      })
    );
    expect(mocks.dismissNotificationAsync).not.toHaveBeenCalled();
  });

  it('sends the typed reply from the headless payload', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    await handleNeedsInputNotificationResponse(
      headlessRaiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledWith({
      kiloSessionId: 'ses_1',
      action: 'reply',
      text: 'ship it',
    });
  });

  it('stashes the session deep link from the headless payload', async () => {
    const handled = await handleNeedsInputNotificationResponse(
      headlessRaiseResponse({ actionIdentifier: NEEDS_INPUT_ACTION_IDS.openSession }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/agent-chat/ses_1?via=push');
  });

  it('dismisses an answer action whose headless payload is unparseable', async () => {
    const handled = await handleNeedsInputNotificationResponse(
      headlessRaiseResponse({ dataString: '{not json' }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
    expect(mocks.dismissNotificationAsync).toHaveBeenCalledWith('needs-input:ses_1');
  });
});

describe('handleNeedsInputNotificationResponse — open PR and open session', () => {
  it('stashes the PR review path for Open PR', async () => {
    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openPr,
        data: raiseData({ prUrl: 'https://github.com/org/repo/pull/7' }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/pr-review/org/repo/7?via=push');
    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
  });

  it('falls back to the session route for an Open PR without a parseable PR', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openPr,
        data: raiseData({ prUrl: 'https://docs.example.com/not-a-pr' }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/agent-chat/ses_1?via=push');
  });

  it('stashes the session path for Open session', async () => {
    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({ actionIdentifier: NEEDS_INPUT_ACTION_IDS.openSession }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(true);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/agent-chat/ses_1?via=push');
  });

  it('keeps an existing notification-sourced destination for a universal link', async () => {
    setPendingDeepLink('/(app)/(tabs)/(3_profile)', 'universal-link');

    await handleNeedsInputNotificationResponse(
      raiseResponse({ actionIdentifier: NEEDS_INPUT_ACTION_IDS.openSession }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/(tabs)/(3_profile)');
  });
});

describe('handleNeedsInputNotificationResponse — reply draft handoff', () => {
  const drafted = raiseData({ answerDraft: 'Use the staging bucket.' });

  it('hands the parked reply to the session when the body is tapped', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        data: drafted,
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.rememberNeedsInputReplyDraft).toHaveBeenCalledWith(
      'ses_1',
      'Use the staging bucket.'
    );
    // The draft never replaces the navigation the tap stashes.
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/agent-chat/ses_1?via=push');
  });

  it.each([NEEDS_INPUT_ACTION_IDS.openSession, NEEDS_INPUT_ACTION_IDS.openPr])(
    'hands the parked reply to the session for %s',
    async actionIdentifier => {
      await handleNeedsInputNotificationResponse(
        raiseResponse({ actionIdentifier, data: drafted }),
        { runInteraction: mocks.runNeedsInputInteraction }
      );

      expect(mocks.rememberNeedsInputReplyDraft).toHaveBeenCalledWith(
        'ses_1',
        'Use the staging bucket.'
      );
    }
  );

  it('hands nothing when the notification carries no reply draft', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.rememberNeedsInputReplyDraft).not.toHaveBeenCalled();
  });
});

describe('handleNeedsInputNotificationResponse — session organization', () => {
  it('stashes the organization a cloud_agent_session tap carries', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        data: raiseData({ organizationId: 'org-9' }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(consumePendingDeepLink()).toEqual({
      href: '/(app)/agent-chat/ses_1?via=push',
      organizationId: 'org-9',
    });
  });

  it('stashes null when the tap carries no organization', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({ actionIdentifier: 'expo.modules.notifications.actions.DEFAULT' }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(consumePendingDeepLink()).toEqual({
      href: '/(app)/agent-chat/ses_1?via=push',
      organizationId: null,
    });
  });

  it('carries the organization on Open session', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openSession,
        data: raiseData({ organizationId: 'org-9' }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(consumePendingDeepLink()).toEqual({
      href: '/(app)/agent-chat/ses_1?via=push',
      organizationId: 'org-9',
    });
  });

  it('carries the organization on Open PR', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openPr,
        data: raiseData({
          prUrl: 'https://github.com/org/repo/pull/7',
          organizationId: 'org-9',
        }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(consumePendingDeepLink()).toEqual({
      href: '/(app)/pr-review/org/repo/7?via=push',
      organizationId: 'org-9',
    });
  });

  it('stashes null for a tap that is not a cloud_agent_session', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        data: { type: 'security_finding', findingId: 'f1', scope: 'personal' },
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(consumePendingDeepLink()).toEqual({
      href: '/(app)/security-agent/personal/findings/f1?via=push',
      organizationId: null,
    });
  });

  it('drops a session tap captured with no account identity when the account settles signed out', async () => {
    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openPr,
        data: raiseData({
          prUrl: 'https://github.com/org/repo/pull/7',
          organizationId: 'org-9',
        }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/pr-review/org/repo/7?via=push');

    // The launch settles signed out: no account owns this session destination,
    // so it must not open — with its organization switch — after a sign-in.
    setCurrentDeepLinkUserId(null);

    expect(getPendingDeepLinkSnapshot()).toBeNull();
    expect(consumePendingDeepLink()).toBeNull();
  });

  it('never restores an anonymous session tap for another account', async () => {
    const records = new Map<string, string>();
    const store = {
      setItemAsync: vi.fn(async (key: string, value: string) => {
        records.set(key, value);
        await Promise.resolve();
      }),
      deleteItemAsync: vi.fn(async (key: string) => {
        records.delete(key);
        await Promise.resolve();
      }),
      getItemAsync: vi.fn(async (key: string) => {
        await Promise.resolve();
        return records.get(key) ?? null;
      }),
    };
    _setSecureStoreForTests(store);

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.openSession,
        data: raiseData({ organizationId: 'org-9' }),
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );
    // The tap was captured before the account settled, so the durable record
    // carries no identity of its own.
    await vi.waitFor(() => {
      expect(records.has(PENDING_DEEP_LINK_KEY)).toBe(true);
    });

    // The process died before the account settled; another account signs in on
    // the next launch. The record restores the session and its organization for
    // that account unless the destination is bound to an identity.
    _resetDeepLinkLaunchForTests();
    _setSecureStoreForTests(store);
    setCurrentDeepLinkUserId('user-b');
    await restorePersistedPendingDeepLink();

    expect(consumePendingDeepLink()).toBeNull();
    expect(getPendingDeepLinkSnapshot()).toBeNull();
  });
});

describe('handleNeedsInputNotificationResponse — default action', () => {
  it('keeps the tap behaviour: stash the payload destination and clear the last response', async () => {
    const response = raiseResponse({
      actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
    });

    const handled = await handleNeedsInputNotificationResponse(response, {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(handled).toBe(false);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/agent-chat/ses_1?via=push');
    expect(mocks.clearLastNotificationResponse).toHaveBeenCalled();
    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
  });

  it('leaves the pending destination alone for a push kind this build does not route', async () => {
    setPendingDeepLink('/(app)/(tabs)/(3_profile)', 'notification');

    // A kind the shared schema does not declare — a retired push, or one a
    // newer server sends: the tap resolves no destination, so nothing opens and
    // no route is stashed.
    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        data: { type: 'retired_kind' },
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(false);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/(tabs)/(3_profile)');
    expect(mocks.clearLastNotificationResponse).not.toHaveBeenCalled();
  });

  it('leaves the pending destination alone for payload data with no destination', async () => {
    setPendingDeepLink('/(app)/(tabs)/(3_profile)', 'notification');

    // This finding payload fails its schema (no finding id), so the tap has no
    // destination at all.
    const handled = await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
        data: { type: 'security_finding', scope: 'personal' },
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(handled).toBe(false);
    expect(getPendingDeepLinkSnapshot()).toBe('/(app)/(tabs)/(3_profile)');
    expect(mocks.clearLastNotificationResponse).not.toHaveBeenCalled();
  });
});

describe('handleNeedsInputNotificationResponse — one interaction per tap', () => {
  it('shares one interaction when a warm-background tap arrives through both the listener and the headless task', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    // Expo delivers the same response twice with the app alive in the
    // background: once to the JS response listener, once to the registered
    // background task — two separately deserialized objects with one OS
    // identity (notification identifier + action).
    const first = handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });
    const second = handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBe(true);
    expect(secondResult).toBe(true);
    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
  });

  it('answers a later tap on the replaced notification again after the first settles', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('retryable');

    // The retryable result replaces the raise under the same identifier with
    // the actions kept, so a second tap carries the same OS identity — and
    // must run again.
    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });
    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent dispatches of every needs-input action id, not only approve', async () => {
    for (const actionIdentifier of [
      NEEDS_INPUT_ACTION_IDS.approve,
      NEEDS_INPUT_ACTION_IDS.reply,
      NEEDS_INPUT_ACTION_IDS.openPr,
      NEEDS_INPUT_ACTION_IDS.openSession,
    ]) {
      mocks.runNeedsInputInteraction.mockResolvedValue('ok');

      // One tap per action id: the iterations must run sequentially so each
      // key's dispatches stay in flight together and never overlap another id.
      // eslint-disable-next-line no-await-in-loop -- sequential per-action-id taps
      await Promise.all([
        handleNeedsInputNotificationResponse(raiseResponse({ actionIdentifier }), {
          runInteraction: mocks.runNeedsInputInteraction,
        }),
        handleNeedsInputNotificationResponse(raiseResponse({ actionIdentifier }), {
          runInteraction: mocks.runNeedsInputInteraction,
        }),
      ]);
    }

    // One interaction per action id: approve once, reply once; the two opens
    // never reach the runner.
    expect(mocks.runNeedsInputInteraction).toHaveBeenCalledTimes(2);
  });
});

describe('handleNeedsInputNotificationResponse — auth fencing', () => {
  it('does not run the interaction or post a result when sign-out is already active', async () => {
    setSignOutActive(true);
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    const handled = await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(handled).toBe(true);
    expect(mocks.runNeedsInputInteraction).not.toHaveBeenCalled();
    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSurfacesFromTray).not.toHaveBeenCalled();
  });

  it.each([
    [
      'sign-out starts',
      () => {
        setSignOutActive(true);
      },
    ],
    [
      'the auth epoch bumps',
      () => {
        bumpAuthEpoch();
      },
    ],
    [
      'the authenticated owner changes',
      () => {
        beginAuthenticatedOwner();
      },
    ],
  ])('suppresses the result when %s while the interaction runs', async (_name, transition) => {
    mocks.runNeedsInputInteraction.mockImplementation(() => {
      transition();
      return Promise.resolve('ok');
    });

    await handleNeedsInputNotificationResponse(
      raiseResponse({
        actionIdentifier: NEEDS_INPUT_ACTION_IDS.reply,
        userText: 'ship it',
      }),
      { runInteraction: mocks.runNeedsInputInteraction }
    );

    expect(mocks.scheduleNotificationAsync).not.toHaveBeenCalled();
    expect(mocks.refreshGlanceableSurfacesFromTray).not.toHaveBeenCalled();
  });

  it('dismisses a posted result when sign-out starts while it is being scheduled', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    mocks.scheduleNotificationAsync.mockImplementation(() => {
      setSignOutActive(true);
      return Promise.resolve();
    });

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
    });

    expect(mocks.dismissNotificationAsync).toHaveBeenCalledExactlyOnceWith('needs-input:ses_1');
    expect(mocks.refreshGlanceableSurfacesFromTray).not.toHaveBeenCalled();
  });
});

describe('handleNeedsInputNotificationResponse — finished report', () => {
  const approveKey = `needs-input:ses_1:${NEEDS_INPUT_ACTION_IDS.approve}`;

  it('reports the response finished once the answer and its result notification are done', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    const finishHandlingResponse = vi.fn<(key: string) => void>();

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      finishHandlingResponse,
    });

    expect(finishHandlingResponse).toHaveBeenCalledExactlyOnceWith(approveKey);
    // iOS may suspend the app as soon as the report arrives, so the result
    // notification must already be posted.
    expect(mocks.scheduleNotificationAsync.mock.invocationCallOrder[0]).toBeLessThan(
      finishHandlingResponse.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('reports the response finished after a failed interaction', async () => {
    mocks.runNeedsInputInteraction.mockRejectedValue(new Error('network down'));
    const finishHandlingResponse = vi.fn<(key: string) => void>();

    await handleNeedsInputNotificationResponse(raiseResponse(), {
      runInteraction: mocks.runNeedsInputInteraction,
      finishHandlingResponse,
    });

    expect(finishHandlingResponse).toHaveBeenCalledExactlyOnceWith(approveKey);
  });

  it('reports the response finished when the dispatch itself throws', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    const finishHandlingResponse = vi.fn<(key: string) => void>();

    await expect(
      handleNeedsInputNotificationResponse(raiseResponse(), {
        runInteraction: mocks.runNeedsInputInteraction,
        readPreviews: () => {
          throw new Error('preferences unreadable');
        },
        finishHandlingResponse,
      })
    ).rejects.toThrow('preferences unreadable');

    expect(finishHandlingResponse).toHaveBeenCalledExactlyOnceWith(approveKey);
  });

  it('reports a response delivered twice once', async () => {
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    const finishHandlingResponse = vi.fn<(key: string) => void>();

    await Promise.all([
      handleNeedsInputNotificationResponse(raiseResponse(), {
        runInteraction: mocks.runNeedsInputInteraction,
        finishHandlingResponse,
      }),
      handleNeedsInputNotificationResponse(raiseResponse(), {
        runInteraction: mocks.runNeedsInputInteraction,
        finishHandlingResponse,
      }),
    ]);

    expect(finishHandlingResponse).toHaveBeenCalledExactlyOnceWith(approveKey);
  });

  it('reports a body tap finished under the mapped default action id', async () => {
    const finishHandlingResponse = vi.fn<(key: string) => void>();

    await handleNeedsInputNotificationResponse(
      raiseResponse({ actionIdentifier: 'expo.modules.notifications.actions.DEFAULT' }),
      { finishHandlingResponse }
    );

    expect(finishHandlingResponse).toHaveBeenCalledExactlyOnceWith(
      'needs-input:ses_1:expo.modules.notifications.actions.DEFAULT'
    );
  });
});

describe('notification locale catalog loading', () => {
  afterEach(() => {
    vi.doUnmock('@kilocode/notifications/i18n');
    vi.resetModules();
  });

  it('defers loading the push catalogs until generic previews need them', async () => {
    let evaluated = false;
    vi.resetModules();
    vi.doMock('@kilocode/notifications/i18n', () => {
      evaluated = true;
      return {
        genericPushContentForPushData: vi.fn(() => ({
          title: 'Generic result title',
          body: 'Generic result body',
        })),
      };
    });

    const actions = await import('./notification-actions');
    expect(evaluated).toBe(false);

    mocks.runNeedsInputInteraction.mockResolvedValue('ok');
    await actions.handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
      readPreviews: () => 'full',
    });
    expect(evaluated).toBe(false);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Fix the bug' }),
      })
    );

    mocks.scheduleNotificationAsync.mockClear();
    await actions.handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
    });
    expect(evaluated).toBe(false);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Fix the bug' }),
      })
    );

    mocks.scheduleNotificationAsync.mockClear();
    await actions.handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
      runInteraction: mocks.runNeedsInputInteraction,
      readPreviews: () => 'generic',
    });
    expect(evaluated).toBe(true);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Generic result title' }),
      })
    );
  });

  it('reports a failed push catalog load and falls back to generic copy without the title', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/notifications/i18n', () => {
      throw new Error('catalog missing');
    });
    mocks.scheduleNotificationAsync.mockClear();
    mocks.captureException.mockClear();
    mocks.runNeedsInputInteraction.mockResolvedValue('ok');

    const actions = await import('./notification-actions');
    await expect(
      actions.handleNeedsInputNotificationResponse(raiseResponse({ title: 'Fix the bug' }), {
        runInteraction: mocks.runNeedsInputInteraction,
        readPreviews: () => 'generic',
      })
    ).resolves.toBe(true);
    expect(mocks.scheduleNotificationAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.objectContaining({ title: 'Agent needs you' }),
      })
    );
    expect(mocks.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          'error.operation': 'needs_input_action_result_title',
        }),
      })
    );
  });
});
