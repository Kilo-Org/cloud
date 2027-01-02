import {
  announceForAccessibility,
  browser,
  buttonByLabel,
  type CapturedConfirm,
  confirmRemoval,
  confirmSpy,
  emptyDescription,
  first,
  hasButtonLabel,
  list,
  MACBOOK,
  mount,
  nodes,
  type PasskeysView,
  press,
  retry,
  rowAction,
  store,
  switchAccount,
  texts,
  toastError,
  toastSuccess,
  UNNAMED,
  USED,
  VERIFY_EMAIL,
  VERIFY_PASSKEY,
  VERIFY_TITLE,
  verifyWithCode,
} from './passkeys-screen.test-helpers';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@/test/render-with-providers';

describe('passkeys-screen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.rows = [MACBOOK, UNNAMED];
    list.supported.mockReturnValue(true);
    list.queryFn.mockImplementation(() => ({ success: true, passkeys: store.rows }));
    list.deleteFn.mockResolvedValue(undefined);
    list.renameFn.mockResolvedValue(undefined);
    list.register.mockResolvedValue({ status: 'ok' });
    // The proof the panel offers: a code to the account's own address, which is
    // the only proof an account adding its first passkey can give.
    list.requestCode.mockResolvedValue({
      status: 'sent',
      challengeId: '3f1c1a9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
    });
    list.authorizeCode.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.authorizeTicket.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.mintTicket.mockResolvedValue({ status: 'ok', ticket: 'ticket-1' });
  });

  // ── Tests ──────────────────────────────────────────────────────────────────

  describe('PasskeysScreen', () => {
    it('shows skeleton rows sized like the final rows while loading', async () => {
      list.queryFn.mockImplementation(async () => {
        await new Promise(() => undefined);
      });
      const view = await mount();

      expect(nodes(view, 'Skeleton')).toHaveLength(9);
      // The Add CTA is on screen from the first frame, in its final slot.
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(true);
      expect(nodes(view, 'EmptyState')).toHaveLength(0);
      view.unmount();
    });

    it('offers creation as the only action when there are no passkeys', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      const empty = first(view, 'EmptyState');
      expect(empty.props.title).toBe('No passkeys yet');
      expect(empty.props.description).toBe('Add a passkey to sign in without a password.');
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(true);
      view.unmount();
    });

    it('keeps the Add control in the header slot, outside the scrolling body', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      // The create control's slot is the header. Nothing the list renders —
      // skeletons, rows, or the empty state — carries it, so its coordinates
      // cannot move when the query settles and swaps one of those for another.
      const header = first(view, 'ScreenHeader');
      expect(
        header.findAll(
          node =>
            String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Add a passkey'
        )
      ).toHaveLength(1);
      const addInsideScroll = first(view, 'ScrollView').findAll(
        node => node.props.accessibilityLabel === 'Add a passkey'
      );
      expect(addInsideScroll).toHaveLength(0);
      view.unmount();
    });

    it('lists a row per passkey with its name and created date', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      expect(texts(view)).toContain('MacBook');
      // A credential the server stored without a name still reads as a passkey.
      expect(texts(view)).toContain('Passkey');
      expect(texts(view)).toContain('Added Jan 1, 2026');
      expect(nodes(view, 'KeyRound')).toHaveLength(2);
      view.unmount();
    });

    it('shows the last-used date only on a passkey the server recorded a use for', async () => {
      // One credential carries a last_used_at and one does not, so the test reads
      // both sides of the condition from the same render.
      store.rows = [USED, MACBOOK];
      const view = await mount();
      await waitFor(() => texts(view).includes('Work laptop'));

      expect(texts(view)).toContain('Work laptop');
      expect(texts(view)).toContain('MacBook');
      expect(texts(view)).toContain('Added Jan 1, 2026');
      // Each fact keeps its own line: a recorded use prints under the added date,
      // and a credential the server has never seen used keeps the date alone.
      expect(texts(view)).toContain('Last used Jan 1, 2026');
      expect(texts(view).filter(text => text === 'Last used Jan 1, 2026')).toHaveLength(1);
      view.unmount();
    });

    it('asks before removing, drops the row, and empties the list when it was the last one', async () => {
      store.rows = [MACBOOK];
      const pendingDelete = Promise.withResolvers<unknown>();
      const releaseDelete = () => {
        pendingDelete.resolve(undefined);
      };
      list.deleteFn.mockImplementation(async () => {
        await pendingDelete.promise;
        store.rows = [];
      });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Remove'));
      // The confirmation is the in-app dialog, not a native alert: the request
      // carries the labels the dialog renders and the onConfirm that removes.
      expect(confirmSpy).toHaveBeenCalledOnce();
      const request = confirmSpy.mock.calls[0]?.[0] as CapturedConfirm;
      expect(request.title).toBe('Remove passkey?');
      expect(request.message).toBe('You will no longer be able to sign in with this passkey.');
      expect(request.confirmLabel).toBe('Remove passkey');

      // Removed optimistically, before the server answered: with no row left, the
      // empty state is the surface. The delete itself waits for fresh proof.
      await confirmRemoval();
      await verifyWithCode(view);
      await waitFor(() => nodes(view, 'EmptyState').length === 1);
      expect(texts(view)).not.toContain('MacBook');
      // The mutation receives its context as a second argument; the variables
      // are what the delete must carry: the one credential and its grant.
      expect(list.deleteFn.mock.calls[0]?.[0]).toEqual({
        id: 'pk-1',
        managementAuthorization: 'auth-1',
      });

      await act(() => {
        releaseDelete();
      });
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(toastSuccess).toHaveBeenCalledWith('Passkey removed.', undefined);
      expect(announceForAccessibility).toHaveBeenCalledWith('Passkey removed.');
      expect(nodes(view, 'EmptyState')).toHaveLength(1);
      view.unmount();
    });

    it('rolls a failed removal back and reports it with a working retry', async () => {
      list.deleteFn.mockRejectedValue(new Error('nope'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Remove'));
      await confirmRemoval();
      await verifyWithCode(view);

      // The row is back, the failure is inline beside it, and the toast carries
      // the server's own message.
      await waitFor(() => texts(view).includes('Could not remove that passkey. Try again.'));
      expect(texts(view)).toContain('MacBook');
      expect(toastError).toHaveBeenCalledWith('nope', undefined);
      expect(announceForAccessibility).toHaveBeenCalledWith('nope');

      // The retry asks for proof again before it re-sends the delete.
      await press(buttonByLabel(view, 'Retry'));
      await verifyWithCode(view);
      await waitFor(() => list.deleteFn.mock.calls.length === 2);
      view.unmount();
    });

    it('shows a retryable load failure when no passkey list ever arrived', async () => {
      list.queryFn.mockRejectedValue(new Error('down'));
      const view = await mount();
      await waitFor(() => nodes(view, 'QueryError').length === 1);

      const error = first(view, 'QueryError');
      expect(error.props.title).toBe('Could not load passkeys');
      expect(error.props.message).toBe('Passkeys are unavailable until this loads.');
      const calls = list.queryFn.mock.calls.length;
      await retry(error);
      expect(list.queryFn.mock.calls.length).toBeGreaterThan(calls);
      view.unmount();
    });

    it('keeps the rows it already rendered when a refresh fails', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      list.queryFn.mockRejectedValue(new Error('down'));
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: list.key });
      });
      await waitFor(() => texts(view).includes('Could not load passkeys'));

      // The rows the screen already rendered are still there, beside the notice.
      expect(texts(view)).toContain('MacBook');
      expect(nodes(view, 'QueryError')).toHaveLength(0);
      view.unmount();
    });

    it('renames through the modal with the current name prefilled and fresh proof', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Rename'));
      const modal = first(view, 'RenameModal');
      expect(modal.props.title).toBe('Rename passkey');
      expect(modal.props.placeholder).toBe('Passkey name');
      expect(modal.props.initialValue).toBe('MacBook');

      await act(async () => {
        await (modal.props.onSave as (name: string) => Promise<void>)('Work laptop');
      });
      // The modal closes with the name captured; the rename waits for proof.
      await waitFor(() => texts(view).includes(VERIFY_TITLE));
      expect(list.renameFn).not.toHaveBeenCalled();

      await verifyWithCode(view);
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(list.renameFn.mock.calls[0]?.[0]).toEqual({
        id: 'pk-1',
        name: 'Work laptop',
        managementAuthorization: 'auth-1',
      });
      expect(toastSuccess).toHaveBeenCalledWith('Passkey renamed.', undefined);
      expect(announceForAccessibility).toHaveBeenCalledWith('Passkey renamed.');
      view.unmount();
    });

    it('reports a failed rename with the server message', async () => {
      list.renameFn.mockRejectedValue(new Error('nope'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Rename'));
      const modal = first(view, 'RenameModal');
      await act(async () => {
        await (modal.props.onSave as (name: string) => Promise<void>)('Work laptop');
      });
      await verifyWithCode(view);
      await waitFor(() => toastError.mock.calls.length > 0);

      expect(toastError).toHaveBeenCalledWith('nope', undefined);
      expect(announceForAccessibility).toHaveBeenCalledWith('nope');
      view.unmount();
    });

    it('locks the removal retry while the retried delete is in flight', async () => {
      // Two passkeys, so the retried delete's optimistic removal leaves a row
      // beside the failure notice instead of emptying the list under it.
      list.deleteFn.mockRejectedValueOnce(new Error('nope'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Remove'));
      await confirmRemoval();
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not remove that passkey. Try again.'));

      // The retried delete is now in flight. While it is, the control must not be
      // startable again: a second tap would send a concurrent delete of the same
      // id whose rollback could hide a passkey the server still has.
      const pendingRetry = Promise.withResolvers<unknown>();
      const releaseRetry = () => {
        pendingRetry.resolve(undefined);
      };
      list.deleteFn.mockImplementation(() => pendingRetry.promise);
      await press(buttonByLabel(view, 'Retry'));
      await verifyWithCode(view);
      await waitFor(() => buttonByLabel(view, 'Retry').props.loading === true);

      const retryButton = buttonByLabel(view, 'Retry');
      // The real Button sets `disabled` from `loading` (button.tsx), so the
      // control cannot be tapped again until this delete settles.
      expect(retryButton.props.loading).toBe(true);
      expect(list.deleteFn).toHaveBeenCalledTimes(2);

      await act(() => {
        releaseRetry();
      });
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(toastSuccess).toHaveBeenCalledWith('Passkey removed.', undefined);
      view.unmount();
    });

    it('drops a removal failure once the passkey is gone from the reconciled list', async () => {
      list.deleteFn.mockRejectedValue(new Error('nope'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Remove'));
      await confirmRemoval();
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not remove that passkey. Try again.'));

      // The passkey is gone from the server list — another device removed it, or
      // the refused call had in fact landed. The same delete can only fail again,
      // so the notice must not outlive the row it was about.
      store.rows = [UNNAMED];
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: list.key });
      });

      await waitFor(() => !texts(view).includes('Could not remove that passkey. Try again.'));
      expect(texts(view)).not.toContain('MacBook');
      expect(texts(view)).toContain('Passkey');
      expect(hasButtonLabel(view, 'Retry')).toBe(false);
      view.unmount();
    });
  });
});

describe('passkeys-screen.failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.rows = [MACBOOK, UNNAMED];
    list.supported.mockReturnValue(true);
    list.queryFn.mockImplementation(() => ({ success: true, passkeys: store.rows }));
    list.deleteFn.mockResolvedValue(undefined);
    list.renameFn.mockResolvedValue(undefined);
    list.register.mockResolvedValue({ status: 'ok' });
    list.requestCode.mockResolvedValue({
      status: 'sent',
      challengeId: '3f1c1a9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
    });
    list.authorizeCode.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.authorizeTicket.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.mintTicket.mockResolvedValue({ status: 'ok', ticket: 'ticket-1' });
  });

  // ── Tests ──────────────────────────────────────────────────────────────────

  describe('PasskeysScreen inline failures', () => {
    it('reports a failed refresh that left the cached list empty, with a working retry', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      list.queryFn.mockRejectedValue(new Error('down'));
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: list.key });
      });
      await waitFor(() => texts(view).includes('Could not load passkeys'));

      // The empty state alone would hide the failure: it stays, and the notice
      // beside it is what says the request failed and offers the retry.
      expect(nodes(view, 'EmptyState')).toHaveLength(1);
      expect(hasButtonLabel(view, 'Retry')).toBe(true);

      const calls = list.queryFn.mock.calls.length;
      await press(buttonByLabel(view, 'Retry'));
      await waitFor(() => list.queryFn.mock.calls.length > calls);
      view.unmount();
    });

    it('does not lock the removal retry while a different removal runs', async () => {
      list.deleteFn.mockRejectedValueOnce(new Error('nope'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(rowAction(view, 'Remove'));
      await confirmRemoval();
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not remove that passkey. Try again.'));

      // A second passkey's removal is running. The retry in the notice names the
      // first one's delete, and that delete is not in flight, so the control must
      // stay startable while the other removal is.
      const pendingOther = Promise.withResolvers<undefined>();
      list.deleteFn.mockImplementation(() => pendingOther.promise);
      confirmSpy.mockClear();
      const removeControls = nodes(view, 'Pressable').filter(
        node => node.props.accessibilityLabel === 'Remove'
      );
      const otherRemove = removeControls[1];
      if (!otherRemove) {
        throw new Error('second row Remove not found');
      }
      await press(otherRemove);
      await confirmRemoval();
      await verifyWithCode(view);

      await waitFor(() => list.deleteFn.mock.calls.length === 2);
      expect(buttonByLabel(view, 'Retry').props.loading).toBe(false);

      await act(() => {
        pendingOther.resolve(undefined);
      });
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      view.unmount();
    });

    it('frees the Add control and names a rejected ceremony as retryable', async () => {
      store.rows = [];
      // `registerPasskey` can reject before its own handling: the request-token
      // read behind the ceremony rejects when the keychain read fails.
      list.register.mockRejectedValue(new Error('keychain read failed'));
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not add a passkey. Try again.'));

      // A rejection must not leave the control loading forever: it is free again
      // and starts a fresh attempt, exactly like any other retryable failure.
      expect(buttonByLabel(view, 'Add a passkey').props.disabled).toBe(false);
      view.unmount();
    });

    it('resets the Add control once the attempt settles: enabled, not loading, still offered', async () => {
      store.rows = [];
      list.register.mockResolvedValue({ status: 'error', failure: 'failed' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not add a passkey. Try again.'));
      // The label re-derivation itself is covered in button.mounted.test.tsx;
      // here the failed ceremony settles back to an enabled, offered control.
      expect(buttonByLabel(view, 'Add a passkey').props.disabled).toBe(false);
      view.unmount();
    });

    it('announces a successful passkey add to assistive technology', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => toastSuccess.mock.calls.length > 0);

      expect(announceForAccessibility).toHaveBeenCalledWith('Passkey added.');
      view.unmount();
    });

    it('announces a cancelled passkey add to assistive technology', async () => {
      list.register.mockResolvedValue({ status: 'error', failure: 'cancelled' });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => toastError.mock.calls.length > 0);

      expect(announceForAccessibility).toHaveBeenCalledWith('Passkey creation was cancelled.');
      view.unmount();
    });

    it('announces an expired-session passkey failure to assistive technology', async () => {
      list.register.mockResolvedValue({ status: 'error', failure: 'session-ended' });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => toastError.mock.calls.length > 0);

      expect(announceForAccessibility).toHaveBeenCalledWith(
        'Your session ended. Please sign in again.'
      );
      view.unmount();
    });

    it('withdraws the Add control when this sign-in can never manage passkeys', async () => {
      store.rows = [MACBOOK];
      list.register.mockResolvedValue({ status: 'error', failure: 'device-unsupported' });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() =>
        texts(view).includes(
          "Passkeys can't be managed with this sign-in. Sign in again in the Kilo app."
        )
      );
      // Repeating the same request cannot succeed, so the control is gone and the
      // notice is the state: the rows the account already has stay listed, and no
      // browser-only instruction is shown anywhere.
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(false);
      expect(texts(view)).toContain('MacBook');
      expect(texts(view).join(' ')).not.toContain('web browser');
      view.unmount();
    });

    it('replaces the empty state hint with the same notice', async () => {
      store.rows = [];
      list.register.mockResolvedValue({ status: 'error', failure: 'device-unsupported' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => !hasButtonLabel(view, 'Add a passkey'));

      // Non-retryable: no retry control, and no Add control that could only be
      // refused the same way again. The notice takes the hint's place.
      expect(hasButtonLabel(view, 'Retry')).toBe(false);
      expect(emptyDescription(view)).toBe(
        "Passkeys can't be managed with this sign-in. Sign in again in the Kilo app."
      );
      view.unmount();
    });

    it('names the reason the control went away when a press lands during the first load', async () => {
      // The footer keeps its coordinates whatever the body renders, so the Add
      // control is pressable while the first load is still skeletons. Its refusal
      // then has no empty state to sit in, and the footer must still say why the
      // control is gone.
      list.queryFn.mockImplementation(() => new Promise<void>(() => undefined));
      list.register.mockResolvedValue({ status: 'error', failure: 'device-unsupported' });
      const view = await mount();
      await waitFor(() => nodes(view, 'Skeleton').length > 0);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => !hasButtonLabel(view, 'Add a passkey'));

      expect(texts(view)).toContain(
        "Passkeys can't be managed with this sign-in. Sign in again in the Kilo app."
      );
      view.unmount();
    });
  });
});

describe('passkeys-screen.sso', () => {
  const APPROVAL_URL = 'https://app.kilo.ai/passkey-approval?request=request-1';

  /** The start answer for a request that is valid for `expiresInMs`. */
  function approvalRequest(expiresInMs = 600_000) {
    return {
      status: 'approval-required' as const,
      requestId: 'request-1',
      approvalUrl: APPROVAL_URL,
      expiresAtMs: Date.now() + expiresInMs,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    store.rows = [MACBOOK];
    list.supported.mockReturnValue(true);
    list.queryFn.mockImplementation(() => ({ success: true, passkeys: store.rows }));
    list.register.mockResolvedValue({ status: 'ok' });
    // The account's domain requires SSO, so no code is sent and the browser
    // approval is the proof it accepts.
    list.requestCode.mockResolvedValue({ status: 'error', failure: 'sso-required' });
    list.startSso.mockResolvedValue(approvalRequest());
    list.collectSso.mockResolvedValue({ status: 'pending' });
    browser.open.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Mount with real timers (the list query needs macrotasks), then take the clock
   * so the approval's zero-delay steps and its poll interval are deterministic.
   */
  async function mountWithClock() {
    const view = await mount();
    await waitFor(() => texts(view).includes('MacBook'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    return view;
  }

  /**
   * Drain the zero-delay work without letting the poll interval fire. One
   * millisecond per turn moves the clock past a timer that was scheduled from
   * inside the previous turn's continuation.
   */
  async function settle(): Promise<void> {
    for (let index = 0; index < 6; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn must finish before the next advances the clock
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
    }
  }

  /** Let the poll interval elapse, with its requests draining as they answer. */
  async function advancePoll(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    await settle();
  }

  /** Ask for the emailed code, which this account's domain refuses into SSO. */
  async function requestProof(view: PasskeysView): Promise<void> {
    await press(buttonByLabel(view, 'Add a passkey'));
    await press(buttonByLabel(view, VERIFY_EMAIL));
    await settle();
  }

  /**
   * The browser approval for an account whose domain requires SSO: the app asks
   * for one bound request, opens the page, and polls until the browser leg
   * approves. Every answer belongs to the attempt that asked, so a cancellation,
   * a sign-out or a newer request cannot be affected by a late one.
   */
  describe('PasskeysScreen SSO approval', () => {
    it('hands an SSO-only account from the refused code to the browser approval', async () => {
      const view = await mountWithClock();
      await requestProof(view);

      // The code was refused because the domain requires SSO, so the app starts
      // the one proof that domain accepts instead of showing a dead field.
      expect(list.requestCode).toHaveBeenCalledWith('person@example.com');
      expect(list.startSso).toHaveBeenCalledWith({ operation: 'enroll' });
      expect(browser.open).toHaveBeenCalledWith(APPROVAL_URL);
      expect(texts(view)).toContain('Waiting for approval…');
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(true);
      view.unmount();
    });

    it('reopens the approval page when the button is pressed', async () => {
      const view = await mountWithClock();
      await requestProof(view);
      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(browser.open).toHaveBeenCalledWith(APPROVAL_URL);

      browser.open.mockClear();
      await press(buttonByLabel(view, 'Open the approval page'));
      await settle();

      expect(browser.open).toHaveBeenCalledTimes(1);
      expect(browser.open).toHaveBeenCalledWith(APPROVAL_URL);
      expect(texts(view)).toContain('Waiting for approval…');
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(true);
      view.unmount();
    });

    it.each([
      ['another origin', 'https://evil.example/passkey-approval?request=request-1'],
      ['unrelated path', 'https://app.kilo.ai/other?request=request-1'],
    ])('refuses an approval URL with %s', async (_label, approvalUrl) => {
      list.startSso.mockResolvedValue({ ...approvalRequest(), approvalUrl });
      const view = await mountWithClock();
      await requestProof(view);

      expect(list.collectSso).not.toHaveBeenCalled();
      expect(browser.open).not.toHaveBeenCalled();
      expect(texts(view)).toContain('Single sign-on approval is unavailable right now. Try again.');
      expect(hasButtonLabel(view, 'Retry')).toBe(true);
      expect(hasButtonLabel(view, 'Cancel')).toBe(true);
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(false);
      view.unmount();
    });

    it('does not route a transient refusal into the browser approval', async () => {
      list.requestCode.mockResolvedValue({ status: 'error', failure: 'retryable' });
      const view = await mountWithClock();
      await requestProof(view);

      // Nothing named the domain, so the browser would fail the same way: the
      // panel keeps the proof choices and names the retry.
      expect(list.startSso).not.toHaveBeenCalled();
      expect(browser.open).not.toHaveBeenCalled();
      expect(texts(view)).toContain('Could not verify. Try again.');
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      view.unmount();
    });

    it('creates the passkey with the grant the browser leg minted', async () => {
      list.collectSso.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValueOnce({
        status: 'authorized',
        authorization: 'sso-grant-1',
        expiresAtMs: Date.now() + 300_000,
      });
      const view = await mountWithClock();
      await requestProof(view);

      // The first poll found no approval yet; the next one, after the interval,
      // carries the grant into the same registration call the other proofs use.
      expect(list.collectSso).toHaveBeenCalledTimes(1);
      expect(list.register).not.toHaveBeenCalled();
      await advancePoll();

      expect(list.collectSso).toHaveBeenCalledTimes(2);
      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'sso-grant-1' });
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(toastSuccess).toHaveBeenCalledWith('Passkey added.', undefined);
      view.unmount();
    });

    it('names an expired approval and starts a new request on Retry', async () => {
      list.startSso.mockResolvedValue(approvalRequest(0));
      const view = await mountWithClock();
      await requestProof(view);

      // The request's own window ended before the browser approved. Nothing was
      // collected, and the panel says so with a retry that is a real request.
      expect(list.collectSso).not.toHaveBeenCalled();
      expect(texts(view)).toContain('That approval expired or was cancelled. Try again.');
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(false);

      await press(buttonByLabel(view, 'Retry'));
      await settle();
      expect(list.startSso).toHaveBeenCalledTimes(2);
      view.unmount();
    });

    it('stops polling when the approval is cancelled', async () => {
      const view = await mountWithClock();
      await requestProof(view);
      expect(list.collectSso).toHaveBeenCalledTimes(1);

      await press(buttonByLabel(view, 'Cancel'));
      await advancePoll();
      await advancePoll();

      // A cancelled attempt owns nothing any more: its page is closed with the
      // API that opened it, and no further poll or write happens.
      expect(browser.dismiss).toHaveBeenCalledWith('auth-session');
      expect(list.collectSso).toHaveBeenCalledTimes(1);
      expect(list.register).not.toHaveBeenCalled();
      expect(texts(view)).not.toContain(VERIFY_TITLE);
      view.unmount();
    });

    it('ignores a grant that arrives after the account changed', async () => {
      const pendingCollect = Promise.withResolvers<unknown>();
      list.collectSso.mockReturnValue(pendingCollect.promise);
      const view = await mountWithClock();
      await requestProof(view);
      expect(list.collectSso).toHaveBeenCalledTimes(1);

      try {
        await switchAccount({ userId: 'user-2', email: 'other@example.com' });
        expect(browser.dismiss).toHaveBeenCalledWith('auth-session');
        await act(() => {
          pendingCollect.resolve({
            status: 'authorized',
            authorization: 'sso-grant-1',
            expiresAtMs: Date.now() + 300_000,
          });
        });
        await settle();

        // The grant belongs to the account that started it, so it cannot create a
        // credential for the account now on screen.
        expect(list.register).not.toHaveBeenCalled();
        expect(texts(view)).not.toContain(VERIFY_TITLE);
      } finally {
        view.unmount();
        await switchAccount({ userId: 'user-1', email: 'person@example.com' });
      }
    });

    it('ignores a grant that arrives after the screen is gone', async () => {
      const pendingCollect = Promise.withResolvers<unknown>();
      list.collectSso.mockReturnValue(pendingCollect.promise);
      const view = await mountWithClock();
      await requestProof(view);

      view.unmount();
      expect(browser.dismiss).toHaveBeenCalledWith('auth-session');
      await act(() => {
        pendingCollect.resolve({
          status: 'authorized',
          authorization: 'sso-grant-1',
          expiresAtMs: Date.now() + 300_000,
        });
      });
      await settle();

      expect(list.register).not.toHaveBeenCalled();
    });

    it('starts one request when Retry is pressed twice', async () => {
      list.startSso.mockResolvedValueOnce({ status: 'error', failure: 'expired' });
      const view = await mountWithClock();
      await requestProof(view);
      expect(list.startSso).toHaveBeenCalledTimes(1);

      const retryButton = buttonByLabel(view, 'Retry');
      await act(() => {
        (retryButton.props.onPress as () => void)();
        (retryButton.props.onPress as () => void)();
      });
      await settle();

      // The second tap found the first step already pending, so only one new
      // request was bound.
      expect(list.startSso).toHaveBeenCalledTimes(2);
      view.unmount();
    });

    it('offers a fresh approval attempt when the browser refuses to open', async () => {
      browser.open.mockRejectedValue(new Error('no browser'));
      const view = await mountWithClock();
      await requestProof(view);

      expect(texts(view)).toContain('Single sign-on approval is unavailable right now. Try again.');
      expect(hasButtonLabel(view, 'Retry')).toBe(true);
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(false);
      expect(list.register).not.toHaveBeenCalled();
      view.unmount();
    });

    it('returns to the proof choices when the start rejects', async () => {
      list.startSso.mockRejectedValue(new Error('network down'));
      const view = await mountWithClock();
      await requestProof(view);

      expect(texts(view)).toContain('Could not verify. Try again.');
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      expect(list.register).not.toHaveBeenCalled();
      view.unmount();
    });

    it('returns to the proof choices when the device proof could not be read', async () => {
      // The admission read behind the start already showed its own message, so
      // the panel offers the choices again instead of a second explanation.
      list.startSso.mockResolvedValue({ status: 'error', failure: 'reported' });
      const view = await mountWithClock();
      await requestProof(view);

      expect(list.startSso).toHaveBeenCalledTimes(1);
      expect(browser.open).not.toHaveBeenCalled();
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      view.unmount();
    });

    it('offers a fresh approval attempt after a rejected poll', async () => {
      list.collectSso.mockRejectedValue(new Error('offline'));
      const view = await mountWithClock();
      await requestProof(view);

      expect(texts(view)).toContain('Single sign-on approval is unavailable right now. Try again.');
      expect(hasButtonLabel(view, 'Retry')).toBe(true);
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(false);
      view.unmount();
    });

    it('closes the approval page before creating the credential', async () => {
      const pageStillPresented = Promise.withResolvers<unknown>();
      const order: string[] = [];
      // iOS keeps the page presented until the app closes it, even though the
      // browser call resolved; the close must land before the native sheet.
      browser.open.mockReturnValue(pageStillPresented.promise);
      browser.dismiss.mockImplementation(() => {
        order.push('dismiss');
      });
      list.register.mockImplementation(() => {
        order.push('register');
        return { status: 'ok' };
      });
      list.collectSso.mockResolvedValueOnce({
        status: 'authorized',
        authorization: 'sso-grant-1',
        expiresAtMs: Date.now() + 300_000,
      });
      const view = await mountWithClock();
      await requestProof(view);
      await waitFor(() => toastSuccess.mock.calls.length > 0);

      expect(order).toEqual(['dismiss', 'register']);
      expect(browser.dismiss).toHaveBeenCalledWith('auth-session');
      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'sso-grant-1' });
      view.unmount();
    });

    it('does not let a cancelled attempt close the page a newer attempt opened', async () => {
      const leftoverCollect = Promise.withResolvers<unknown>();
      list.collectSso.mockReturnValueOnce(leftoverCollect.promise);
      const view = await mountWithClock();
      await requestProof(view);
      expect(browser.open).toHaveBeenCalledTimes(1);

      await press(buttonByLabel(view, 'Cancel'));
      expect(browser.dismiss).toHaveBeenCalledTimes(1);

      // The next attempt owns its own page.
      await requestProof(view);
      expect(browser.open).toHaveBeenCalledTimes(2);

      // The cancelled attempt's grant arrives late. It authorizes nothing, and it
      // cannot close the page someone is using now.
      await act(() => {
        leftoverCollect.resolve({
          status: 'authorized',
          authorization: 'sso-grant-1',
          expiresAtMs: Date.now() + 300_000,
        });
      });
      await settle();

      expect(list.register).not.toHaveBeenCalled();
      expect(browser.dismiss).toHaveBeenCalledTimes(1);
      view.unmount();
    });

    it('names a lost approval and offers a reachable retry', async () => {
      list.collectSso.mockResolvedValue({ status: 'error', failure: 'expired' });
      const view = await mountWithClock();
      await requestProof(view);

      expect(texts(view)).toContain('That approval expired or was cancelled. Try again.');
      expect(hasButtonLabel(view, 'Retry')).toBe(true);
      expect(hasButtonLabel(view, 'Open the approval page')).toBe(false);
      view.unmount();
    });
  });
});

describe('passkeys-screen.verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.rows = [MACBOOK, UNNAMED];
    list.supported.mockReturnValue(true);
    list.queryFn.mockImplementation(() => ({ success: true, passkeys: store.rows }));
    list.deleteFn.mockResolvedValue(undefined);
    list.renameFn.mockResolvedValue(undefined);
    list.register.mockResolvedValue({ status: 'ok' });
    list.requestCode.mockResolvedValue({
      status: 'sent',
      challengeId: '3f1c1a9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
    });
    list.authorizeCode.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.authorizeTicket.mockResolvedValue({
      status: 'authorized',
      authorization: 'auth-1',
      expiresAtMs: Date.now() + 300_000,
    });
    list.mintTicket.mockResolvedValue({ status: 'ok', ticket: 'ticket-1' });
  });

  /**
   * The screen's fresh-primary-verification panel: every management operation is
   * preceded by proof given in the app, and every refusal it can produce lands
   * somewhere the person can act on.
   */
  describe('PasskeysScreen verification', () => {
    it('offers both proofs when the account has a passkey', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await waitFor(() => texts(view).includes(VERIFY_TITLE));

      expect(hasButtonLabel(view, VERIFY_PASSKEY)).toBe(true);
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      // Nothing was requested or written before the person chose a proof.
      expect(list.requestCode).not.toHaveBeenCalled();
      expect(list.register).not.toHaveBeenCalled();
      view.unmount();
    });

    it('offers only the emailed code to an account that has no passkey yet', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await waitFor(() => texts(view).includes(VERIFY_TITLE));

      // There is no passkey to assert, so the code is the one working proof.
      expect(hasButtonLabel(view, VERIFY_PASSKEY)).toBe(false);
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      // The panel sits above the same empty state, from the top of the body: the
      // screen does not swap the state out while the proof is chosen.
      expect(nodes(view, 'EmptyState')).toHaveLength(1);
      expect(first(view, 'EmptyState').props.placement).toBe('top');
      await press(buttonByLabel(view, 'Cancel'));
      await waitFor(() => first(view, 'EmptyState').props.placement === 'center');
      expect(nodes(view, 'EmptyState')).toHaveLength(1);
      view.unmount();
    });

    it('authorizes with a passkey assertion and creates the credential with it', async () => {
      // The account has a credential to assert, so the passkey proof is offered.
      store.rows = [MACBOOK];
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_PASSKEY));
      await waitFor(() => toastSuccess.mock.calls.length > 0);

      // The ceremony runs to a ticket; the session is not replaced by it.
      expect(list.mintTicket).toHaveBeenCalledOnce();
      expect(list.authorizeTicket).toHaveBeenCalledWith({
        operation: 'enroll',
        ticket: 'ticket-1',
      });
      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'auth-1' });
      expect(list.authorizeCode).not.toHaveBeenCalled();
      view.unmount();
    });

    it('keeps the code field when the code is refused, then accepts a corrected one', async () => {
      store.rows = [];
      list.authorizeCode.mockResolvedValueOnce({ status: 'error', failure: 'invalid-code' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view, '000000');
      // The field carries the refusal: the panel never renders a second copy.
      await waitFor(
        () => first(view, 'FormField').props.error === 'That code did not match. Try again.'
      );

      // The challenge survived the refusal: the same field is still there, and a
      // second submit reuses it rather than asking for another email.
      expect(nodes(view, 'FormField')).toHaveLength(1);
      expect(list.requestCode).toHaveBeenCalledOnce();
      const field = first(view, 'FormField');
      await act(() => {
        (field.props.onChangeText as (value: string) => void)('123456');
      });
      await press(buttonByLabel(view, 'Verify code'));
      await waitFor(() => toastSuccess.mock.calls.length > 0);

      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'auth-1' });
      view.unmount();
    });

    it('accepts a corrected code after a queued submit sees a cleared field', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);
      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => nodes(view, 'FormField').length === 1);
      const field = first(view, 'FormField');
      const changeCode = field.props.onChangeText as (value: string) => void;
      await act(() => {
        changeCode('123456');
      });
      const queuedSubmit = buttonByLabel(view, 'Verify code').props.onPress as () => void;
      await act(() => {
        changeCode(' ');
      });
      await act(() => {
        queuedSubmit();
      });
      expect(list.authorizeCode).not.toHaveBeenCalled();
      await act(() => {
        changeCode('123456');
      });
      await press(buttonByLabel(view, 'Verify code'));
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(list.authorizeCode).toHaveBeenCalledOnce();
      view.unmount();
    });

    it('names a spent attempt budget and offers a new code', async () => {
      store.rows = [];
      list.authorizeCode.mockResolvedValue({ status: 'error', failure: 'too-many-attempts' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(
        () => first(view, 'FormField').props.error === 'Too many attempts. Send a new code.'
      );

      // Sending a new code is the next step, and it is a real request, not a
      // repeating submit against the spent one.
      await press(buttonByLabel(view, 'Resend code'));
      await waitFor(() => list.requestCode.mock.calls.length === 2);
      view.unmount();
    });

    it('writes nothing when the panel is cancelled', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, 'Cancel'));

      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(false);
      expect(list.register).not.toHaveBeenCalled();
      expect(list.requestCode).not.toHaveBeenCalled();
      expect(texts(view)).toContain('MacBook');
      view.unmount();
    });

    it('blocks with a localized next step when this sign-in cannot manage passkeys', async () => {
      store.rows = [];
      list.authorizeCode.mockResolvedValue({ status: 'error', failure: 'device-unsupported' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() =>
        texts(view).includes(
          "Passkeys can't be managed with this sign-in. Sign in again in the Kilo app."
        )
      );

      // Terminal for this credential: no proof is offered again, and the raw
      // server code never reaches the screen.
      expect(hasButtonLabel(view, 'Verify code')).toBe(false);
      expect(texts(view).join(' ')).not.toContain('PASSKEY_MANAGEMENT');
      expect(hasButtonLabel(view, 'Close')).toBe(true);
      view.unmount();
    });

    it('withdraws the passkey offer when this device has none for the account', async () => {
      store.rows = [MACBOOK];
      list.mintTicket.mockResolvedValue({ status: 'error', failure: 'no-passkey' });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_PASSKEY));
      await waitFor(() =>
        texts(view).includes(
          'This device has no passkey for this account. Use an emailed code instead.'
        )
      );

      expect(hasButtonLabel(view, VERIFY_PASSKEY)).toBe(false);
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      view.unmount();
    });

    it('sends one code when the choice is pressed twice', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      const emailButton = buttonByLabel(view, VERIFY_EMAIL);
      await act(() => {
        (emailButton.props.onPress as () => void)();
        (emailButton.props.onPress as () => void)();
      });

      expect(list.requestCode).toHaveBeenCalledOnce();
      view.unmount();
    });

    it('asks for proof again when the server says the authorization is gone', async () => {
      store.rows = [];
      list.register.mockResolvedValueOnce({ status: 'error', failure: 'management-required' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes(VERIFY_EMAIL));

      // The refusal is answered by the panel, in the app, not by a raw code or a
      // browser instruction.
      expect(texts(view).join(' ')).not.toContain('PASSKEY_MANAGEMENT');
      await verifyWithCode(view);
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(list.register).toHaveBeenCalledTimes(2);
      view.unmount();
    });

    it('names an expired verification and asks for proof again', async () => {
      store.rows = [];
      list.register.mockResolvedValueOnce({ status: 'error', failure: 'authorization-invalid' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('That verification expired. Verify again.'));
      view.unmount();
    });

    it('verifies in the app before adding, then refreshes the list', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      // The Add control asks for fresh proof first: nothing is created on the tap.
      await press(buttonByLabel(view, 'Add a passkey'));
      await waitFor(() => texts(view).includes(VERIFY_TITLE));
      expect(list.register).not.toHaveBeenCalled();

      await verifyWithCode(view);
      await waitFor(() => toastSuccess.mock.calls.length > 0);

      expect(list.requestCode).toHaveBeenCalledWith('person@example.com');
      expect(list.authorizeCode).toHaveBeenCalledWith({
        operation: 'enroll',
        email: 'person@example.com',
        code: '123456',
        challengeId: '3f1c1a9e-1c1a-4b6e-9f0e-1d2c3b4a5e6f',
      });
      // The bearer alone is not proof: the credential is created with the
      // authorization the proof minted, which the server consumes.
      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'auth-1' });
      expect(toastSuccess).toHaveBeenCalledWith('Passkey added.', undefined);
      expect(list.queryFn.mock.calls.length).toBeGreaterThan(1);
      view.unmount();
    });

    it('hides the Add control and names the reason on a device that cannot create passkeys', async () => {
      list.supported.mockReturnValue(false);
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      // The device can never create one, so the notice stands alone and the
      // existing passkeys still list.
      expect(texts(view)).toContain('This device cannot create passkeys.');
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(false);
      expect(hasButtonLabel(view, 'Retry')).toBe(false);
      expect(texts(view)).toContain('Passkey');
      expect(nodes(view, 'KeyRound')).toHaveLength(2);
      view.unmount();
    });

    it('shows the unsupported notice instead of creation when there are no passkeys and the device cannot create them', async () => {
      store.rows = [];
      list.supported.mockReturnValue(false);
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      const empty = first(view, 'EmptyState');
      // The creation hint would name the Add control this device cannot offer, so
      // the notice is the description and the state has no action at all.
      expect(emptyDescription(view)).toBe('This device cannot create passkeys.');
      expect(empty.props.action).toBeUndefined();
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(false);
      view.unmount();
    });

    it('drops the Add control when the ceremony refuses as unsupported', async () => {
      store.rows = [];
      list.register.mockResolvedValue({ status: 'error', failure: 'unsupported' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => !hasButtonLabel(view, 'Add a passkey'));

      // Non-retryable: no retry control, and no Add control that could only fail
      // the same way again. The notice replaces the hint the control annotated.
      expect(hasButtonLabel(view, 'Retry')).toBe(false);
      expect(emptyDescription(view)).toBe('This device cannot create passkeys.');
      view.unmount();
    });

    it('keeps the Add CTA and names the reason when creation fails retryably', async () => {
      store.rows = [];
      list.register.mockResolvedValue({ status: 'error', failure: 'failed' });
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => texts(view).includes('Could not add a passkey. Try again.'));

      // Retryable: the same control starts a fresh attempt.
      expect(hasButtonLabel(view, 'Add a passkey')).toBe(true);
      view.unmount();
    });

    it('leaves the list unchanged and toasts when the creation sheet is cancelled', async () => {
      list.register.mockResolvedValue({ status: 'error', failure: 'cancelled' });
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => toastError.mock.calls.length > 0);

      expect(toastError).toHaveBeenCalledWith('Passkey creation was cancelled.', undefined);
      expect(texts(view)).toContain('MacBook');
      expect(texts(view)).toContain('Passkey');
      expect(nodes(view, 'KeyRound')).toHaveLength(2);
      view.unmount();
    });

    it('returns to the proof choices when the passkey boundary rejects', async () => {
      store.rows = [MACBOOK];
      // The request-token read behind the mint can reject; that must be a
      // retryable panel state, not an unhandled rejection.
      list.mintTicket.mockRejectedValue(new Error('keychain read failed'));
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_PASSKEY));
      await waitFor(() => texts(view).includes('Could not verify. Try again.'));

      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      expect(list.register).not.toHaveBeenCalled();
      view.unmount();
    });

    it('returns to the proof choices when the code request rejects', async () => {
      store.rows = [];
      list.requestCode.mockRejectedValue(new Error('offline'));
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => texts(view).includes('Could not verify. Try again.'));

      // The same choice is a working retry.
      expect(hasButtonLabel(view, VERIFY_EMAIL)).toBe(true);
      expect(list.register).not.toHaveBeenCalled();
      view.unmount();
    });

    it('keeps the code field usable when the mint rejects', async () => {
      store.rows = [];
      list.authorizeCode.mockRejectedValueOnce(new Error('admission read failed'));
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await verifyWithCode(view);
      await waitFor(() => first(view, 'FormField').props.error === 'Could not verify. Try again.');

      // The challenge and the field survive a rejected boundary: the same code
      // can be submitted again, and this time the mint answers.
      expect(nodes(view, 'FormField')).toHaveLength(1);
      expect(list.requestCode).toHaveBeenCalledOnce();
      const field = first(view, 'FormField');
      await act(() => {
        (field.props.onChangeText as (value: string) => void)('123456');
      });
      await press(buttonByLabel(view, 'Verify code'));
      await waitFor(() => toastSuccess.mock.calls.length > 0);
      expect(list.register).toHaveBeenCalledWith({ managementAuthorization: 'auth-1' });
      view.unmount();
    });

    it('caps the code field at the six digits a code holds', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => nodes(view, 'FormField').length === 1);

      expect(first(view, 'FormField').props.maxLength).toBe(6);
      view.unmount();
    });

    it('refuses a pasted paragraph as a code', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => nodes(view, 'FormField').length === 1);
      const field = first(view, 'FormField');
      await act(() => {
        (field.props.onChangeText as (value: string) => void)('note'.repeat(700));
      });

      // Prose is not a code: the submit stays disabled, so nothing is sent.
      expect(buttonByLabel(view, 'Verify code').props.disabled).toBe(true);
      expect(list.authorizeCode).not.toHaveBeenCalled();
      view.unmount();
    });

    it('keeps the submit disabled while the field holds letters among digits', async () => {
      const view = await mount();
      await waitFor(() => texts(view).includes('MacBook'));

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => nodes(view, 'FormField').length === 1);
      const field = first(view, 'FormField');
      await act(() => {
        (field.props.onChangeText as (value: string) => void)('12ab34');
      });

      expect(buttonByLabel(view, 'Verify code').props.disabled).toBe(true);
      expect(list.authorizeCode).not.toHaveBeenCalled();
      view.unmount();
    });

    it('folds a code typed in Arabic-Indic digits to the ASCII the server expects', async () => {
      store.rows = [];
      const view = await mount();
      await waitFor(() => nodes(view, 'EmptyState').length === 1);

      await press(buttonByLabel(view, 'Add a passkey'));
      await press(buttonByLabel(view, VERIFY_EMAIL));
      await waitFor(() => nodes(view, 'FormField').length === 1);
      const field = first(view, 'FormField');
      await act(() => {
        (field.props.onChangeText as (value: string) => void)('٢٤٦٨١٠');
      });

      // The same code in another script's digits is a complete code, and the
      // server is given the ASCII it issued.
      await press(buttonByLabel(view, 'Verify code'));
      await waitFor(() => list.authorizeCode.mock.calls.length === 1);
      expect(list.authorizeCode.mock.calls[0]?.[0]).toMatchObject({ code: '246810' });
      view.unmount();
    });
  });
});
