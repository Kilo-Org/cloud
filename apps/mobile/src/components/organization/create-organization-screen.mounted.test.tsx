/* eslint-disable max-lines -- one mounted suite for the create contract: the name gate, the three exits,
   the failure announcement, the offline settle and the durable draft share one mock harness. */

// Create-organization screen contract: an empty name is refused before any
// request, a valid one creates with `autoAddCreator`, the new organization
// becomes the selection and the stack lands on its setup checklist — opened
// over the hub the boundary entered with, replaced in place from the Profile
// entry — a create whose screen was left only refreshes the list, a failed refresh
// reports the organization without moving the selection, a failure is
// announced through the status line and frees the form even while the
// connectivity manager reports the device offline, the submit control stays
// disabled until a name is typed, and the durable draft restores the name and
// is cleared once the create lands. The tRPC client is mocked so no request
// leaves the test.

import { createElement } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import '@/i18n';
// Rendered for real: the announced-status contract — a polite live region on
// Android, `announceForAccessibility` on iOS — is what the failure cases pin.
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { CreateOrganizationScreen } from './create-organization-screen';
import {
  ORGANIZATION_HUB_PATH,
  ORGANIZATION_HUB_ROUTE_NAME,
  ORGANIZATION_SETUP_PATH,
} from '@/lib/organization-navigation';

// `vi.mock` factories are hoisted above the statements in this file, so the
// shared doubles live in `vi.hoisted` and the factories only read them.
const mocks = vi.hoisted(() => ({
  createMutate: vi.fn(),
  // Stands in for tRPC's own `mutationOptions`, which emits the key and the
  // function alongside the caller's options.
  createOptions: vi.fn((options: Record<string, unknown>) => ({
    ...options,
    mutationKey: ['organizations.create'],
    mutationFn: (input: { name: string; autoAddCreator?: boolean }) => mocks.createMutate(input),
  })),
  replace: vi.fn(),
  setOrganizationId: vi.fn(),
  focused: { current: true },
}));

// The durable draft, controllable per case: the form keeps its name here
// because a language-direction change reloads the bundle without cleanup.
const formDraft = vi.hoisted(() => {
  const save = vi.fn<(value: unknown) => void>();
  const clear = vi.fn<() => void>();
  const current: {
    kind: 'loading' | 'ready';
    value: { name: string } | null;
  } = { kind: 'ready', value: null };
  const useFormDraft = vi.fn(
    (_input: { userId?: string; isIdentityLoading: boolean; entityKey: string }) =>
      current.kind === 'loading'
        ? { kind: 'loading' as const }
        : { kind: 'ready' as const, value: current.value, save, clear }
  );
  return { save, clear, current, useFormDraft };
});

// The organization Stack this screen is mounted in. The router doubles below
// mutate it the way the real one does, so a test reads the end state of a
// navigation as well as the call that produced it.
const stack = vi.hoisted((): { routes: { name: string }[]; index: number } => ({
  routes: [],
  index: 0,
}));
const router = vi.hoisted(() => ({
  dismissTo: vi.fn<(href: unknown) => void>(),
  push: vi.fn<(href: unknown) => void>(),
}));

vi.mock('expo-router', () => ({
  // `dismissTo` dispatches POP_TO: find the destination at or below the current
  // index and truncate everything above it. The hub is the `index` route here,
  // so a matching path pops back to it.
  useRouter: () => ({
    dismissTo: (href: unknown) => {
      router.dismissTo(href);
      const hub = stack.routes.findLastIndex(route => route.name === ORGANIZATION_HUB_ROUTE_NAME);
      if (hub === -1) {
        stack.routes.splice(0, stack.routes.length, { name: String(href) });
      } else {
        stack.routes.splice(hub + 1);
      }
      stack.index = stack.routes.length - 1;
    },
    push: (href: unknown) => {
      router.push(href);
      stack.routes.push({ name: String(href) });
      stack.index = stack.routes.length - 1;
    },
  }),
  useNavigation: () => ({
    getState: () => ({ index: stack.index, routes: stack.routes }),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryKey: () => ['organizations.list'] },
      // The screen builds its mutation from the typed options it ships with, so
      // the mounted behavior covers the options tRPC would attach in the app.
      create: { mutationOptions: mocks.createOptions },
    },
  }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));

vi.mock('@/lib/persist/drafts', () => ({
  CREATE_ORGANIZATION_FORM_DRAFT_KEY: 'organization-create-form',
}));

vi.mock('@/lib/persist/use-form-draft', () => ({ useFormDraft: formDraft.useFormDraft }));

vi.mock('@/lib/organization-context', () => ({ useOrganization: () => mocks }));

// The create completes outside the screen's lifetime, so the focus answer and
// the hub navigation are the doubles this file drives.
vi.mock('@/lib/navigation/route-focus', () => ({
  useRouteFocused: () => mocks.focused.current,
}));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: mocks.replace }),
}));

// The create's copy lookup is recorded so the test can prove the reader it
// asks for: a create runs outside any organization, so it must ask for the
// copy every reader gets rather than a role's.
const errorCopy = vi.hoisted(() => ({ lookup: vi.fn() }));

vi.mock('@/lib/server-error-copy', () => ({
  // Rest parameters: the recorded call keeps the caller's own arity, so a
  // caller that reads no role is distinguishable from one that passes it.
  organizationErrorMessage: (...args: [unknown, boolean?]) => {
    errorCopy.lookup(...args);
    const [error] = args;
    return error instanceof Error ? error.message : 'Failed';
  },
}));

vi.mock('@/lib/a11y/tap-target', () => ({ STATE_ACTION_CLASS: 'state-action' }));

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return { ScreenHeader: (props: { title?: string }) => h('ScreenHeader', props) };
});

vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));

vi.mock('@/components/ui/input', async () => {
  const { createElement: h } = await import('react');
  return { Input: (props: Record<string, unknown>) => h('Input', props) };
});

vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Button', props, props.children as never),
  };
});

vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});

// `AccessibleStatus` renders live, so its iOS announcement channel is the
// surface the failure cases assert.
const announce = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
  Platform: { OS: 'ios' },
  AccessibilityInfo: { announceForAccessibility: announce },
}));

function mount() {
  return renderWithProviders(createElement(CreateOrganizationScreen));
}

type Handler = (value?: string) => void;

/**
 * The element's prop callback, narrowed out of the renderer's untyped props so
 * the call is checked rather than an unsafe `any` invocation.
 */
function handlerOf(
  node: ReactTestInstance,
  name: 'onPress' | 'onChangeText' | 'onSubmitEditing'
): Handler | undefined {
  const handler: unknown = node.props[name];
  return typeof handler === 'function' ? (handler as Handler) : undefined;
}

function inputOf(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByType('Input');
}

function submitOf(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByType('Button');
}

function texts(renderer: ReactTestRenderer): unknown[] {
  return renderer.root.findAllByType('Text').flatMap(node => node.props.children);
}

/** The status line's `AccessibleStatus`, matched only while it renders a line. */
function statusOf(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.find(node => node.type === AccessibleStatus && node.props.message != null);
}

async function type(renderer: ReactTestRenderer, value: string) {
  await act(() => {
    handlerOf(inputOf(renderer), 'onChangeText')?.(value);
  });
}

/** Put the screen in a Stack that holds exactly these route names. */
function setStack(names: string[]) {
  stack.routes.splice(0, stack.routes.length, ...names.map(name => ({ name })));
  stack.index = stack.routes.length - 1;
}

beforeEach(() => {
  mocks.createMutate.mockReset();
  mocks.createOptions.mockClear();
  mocks.replace.mockClear();
  mocks.setOrganizationId.mockClear();
  mocks.focused.current = true;
  formDraft.save.mockClear();
  formDraft.clear.mockClear();
  formDraft.current.kind = 'ready';
  formDraft.current.value = null;
  errorCopy.lookup.mockClear();
  router.dismissTo.mockClear();
  router.push.mockClear();
  announce.mockClear();
  // A case that leaves the device offline must not park the next one with a
  // paused scheduler.
  onlineManager.setOnline(true);
  // The Profile entry pushes create: it is the only route of the organization
  // Stack when it mounts.
  setStack(['create']);
});

describe('CreateOrganizationScreen', () => {
  it('refuses an empty name without a request', async () => {
    const { renderer, unmount } = await mount();

    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.createMutate).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Enter an organization name.');
    unmount();
  });

  it('keeps the submit control disabled until a name is typed', async () => {
    const { renderer, unmount } = await mount();

    expect(submitOf(renderer).props.disabled).toBe(true);
    await type(renderer, '  Acme  ');
    expect(submitOf(renderer).props.disabled).toBe(false);
    unmount();
  });

  it('refuses a name of only invisible characters without a request', async () => {
    const { renderer, unmount } = await mount();

    // `String.prototype.trim` keeps zero-width spaces, so the old gate called
    // this a name; the server's visible-character rule refuses it.
    await type(renderer, '\u200B\u200B\u200B');
    expect(submitOf(renderer).props.disabled).toBe(true);
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.createMutate).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('Enter an organization name.');
    unmount();
  });

  it('creates with the trimmed name, selects the new organization and lands on its setup checklist', async () => {
    // The Profile entry pushes create over no hub, so the completion replaces
    // create with setup and retires the create route after its transition.
    setStack(['create']);
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    // The refresh the completion waits for has to carry the membership, or the
    // selection would read as a lost membership.
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, '  Acme  ');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    // `autoAddCreator` is the server's default-off flag the caller must send to
    // become the new organization's owner.
    expect(mocks.createMutate).toHaveBeenCalledWith({ name: 'Acme', autoAddCreator: true });
    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-new');
    expect(mocks.replace).toHaveBeenCalledWith(ORGANIZATION_SETUP_PATH);
    expect(router.dismissTo).not.toHaveBeenCalled();
    unmount();
  });

  it('opens setup over the hub the boundary entered with instead of adding a second hub', async () => {
    // The boundary's no-organization state enters create with the hub already
    // beneath it, so the completion pops over that hub and pushes setup above it.
    setStack([ORGANIZATION_HUB_ROUTE_NAME, 'create']);
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-new');
    // One POP_TO over the existing hub, then setup above it.
    expect(router.dismissTo).toHaveBeenCalledTimes(1);
    expect(router.dismissTo).toHaveBeenCalledWith(ORGANIZATION_HUB_PATH);
    expect(router.push).toHaveBeenCalledTimes(1);
    expect(router.push).toHaveBeenCalledWith(ORGANIZATION_SETUP_PATH);
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(stack.routes).toEqual([
      { name: ORGANIZATION_HUB_ROUTE_NAME },
      { name: ORGANIZATION_SETUP_PATH },
    ]);
    unmount();
  });

  it('replaces the create route with setup when the hub is not beneath it', async () => {
    // A POP_TO with no matching route rewrites the stack in one commit, the
    // shape the Android native stack crashes on, so the push-based entry keeps
    // the stack-safe replace.
    setStack(['create']);
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-new');
    expect(mocks.replace).toHaveBeenCalledWith(ORGANIZATION_SETUP_PATH);
    expect(router.dismissTo).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the submit control disabled while the completion runs', async () => {
    const pending = Promise.withResolvers<{ organization: { id: string } }>();
    mocks.createMutate.mockReturnValue(pending.promise);
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    expect(submitOf(renderer).props.disabled).toBe(true);

    await act(() => {
      pending.resolve({ organization: { id: 'org-new' } });
    });
    expect(submitOf(renderer).props.disabled).toBe(false);
    unmount();
  });

  it('leaves the selection alone when the screen lost focus before the create finished', async () => {
    const pending = Promise.withResolvers<{ organization: { id: string } }>();
    mocks.createMutate.mockReturnValue(pending.promise);
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    // A push covers the screen without unmounting it, so the create must not
    // move the selection of a screen the person is no longer looking at. In the
    // app the blur subscription re-renders the screen; the field edit here
    // gives the component that render, and the focus ref follows it.
    mocks.focused.current = false;
    await type(renderer, '  ');
    await act(() => {
      pending.resolve({ organization: { id: 'org-new' } });
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['organizations.list'] });
    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    unmount();
  });

  it('only refreshes the list when the screen was left before the create finished', async () => {
    const pending = Promise.withResolvers<{ organization: { id: string } }>();
    mocks.createMutate.mockReturnValue(pending.promise);
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    unmount();
    await act(() => {
      pending.resolve({ organization: { id: 'org-new' } });
    });

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['organizations.list'] });
    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('keeps the selection when the refreshed list does not carry the new organization', async () => {
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    // The refetch behind the invalidation failed, so the list still holds the
    // memberships from before the create.
    queryClient.setQueryData(['organizations.list'], []);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain(
      'Organization created. It will appear in the picker shortly.'
    );
    unmount();
  });

  it('shows the server copy when the create fails', async () => {
    mocks.createMutate.mockRejectedValue(
      new Error('You already own the maximum number of organizations.')
    );
    const { renderer, unmount } = await mount();

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.replace).not.toHaveBeenCalled();
    expect(texts(renderer)).toContain('You already own the maximum number of organizations.');
    unmount();
  });

  it('reports a failure through the announced status line', async () => {
    mocks.createMutate.mockRejectedValue(
      new Error('You already own the maximum number of organizations.')
    );
    const { renderer, unmount } = await mount();

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    const status = statusOf(renderer);
    expect(status.props.message).toBe('You already own the maximum number of organizations.');
    expect(status.props.tone).toBe('error');
    // The iOS announcement channel; Android reads the same status through the
    // live region `AccessibleStatus` renders.
    expect(announce).toHaveBeenCalledWith('You already own the maximum number of organizations.');
    unmount();
  });

  it('announces a repeated identical refusal as a new event', async () => {
    const { renderer, unmount } = await mount();

    // The keyboard's Done action, not the submit button: with no name typed the
    // button is disabled, so a person reaches a second identical refusal only
    // from the field.
    await act(() => {
      handlerOf(inputOf(renderer), 'onSubmitEditing')?.();
    });
    expect(texts(renderer)).toContain('Enter an organization name.');
    expect(mocks.createMutate).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Enter an organization name.');
    const first = statusOf(renderer);

    // Nothing typed between the submits, so the line stays rendered with the
    // same words. Only the keyed remount makes that a new announcement: the
    // announcement hook's own dedupe would drop an unchanged message.
    await act(() => {
      handlerOf(inputOf(renderer), 'onSubmitEditing')?.();
    });

    expect(statusOf(renderer)).not.toBe(first);
    expect(statusOf(renderer).props.message).toBe('Enter an organization name.');
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenLastCalledWith('Enter an organization name.');
    // A fresh instance, not a second line: the screen still shows one.
    expect(renderer.root.findAll(node => node.type === AccessibleStatus)).toHaveLength(1);
    unmount();
  });

  it('settles the form when the request cannot reach the server and the retry then succeeds', async () => {
    // The online manager reporting offline pauses a default `networkMode:
    // 'online'` mutation forever: no request, `isPending` never settles, and
    // the form stays locked. `networkMode: 'always'` sends it, so the
    // unreachable request rejects and the form returns through `onError`.
    onlineManager.setOnline(false);
    mocks.createMutate.mockRejectedValueOnce(new Error('offline fixture'));
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    const status = statusOf(renderer);
    expect(status.props.message).toBe('offline fixture');
    expect(status.props.tone).toBe('error');
    expect(announce).toHaveBeenLastCalledWith('offline fixture');
    expect(mocks.createMutate).toHaveBeenCalledTimes(1);
    // The failure released the form: the tap target and the field are back.
    expect(submitOf(renderer).props.disabled).toBe(false);
    expect(inputOf(renderer).props.editable).toBe(true);

    // Back online, the same name creates for real.
    onlineManager.setOnline(true);
    mocks.createMutate.mockResolvedValueOnce({ organization: { id: 'org-new' } });
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-new');
    expect(mocks.replace).toHaveBeenCalledWith(ORGANIZATION_SETUP_PATH);
    unmount();
  });

  it('settles the form while offline when the create itself succeeds', async () => {
    // Radio off with the create still reaching the server (an edge server
    // accepts it): the list refetch the completion awaits must not pause, or
    // the submit stays busy over a created-but-unaddressable organization.
    onlineManager.setOnline(false);
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    // The refetch behind the invalidation could not be served; the list still
    // says the membership is missing, so the screen reports it and moves on
    // instead of holding the busy state.
    queryClient.setQueryData(['organizations.list'], []);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(submitOf(renderer).props.disabled).toBe(false);
    expect(statusOf(renderer).props.message).toBe(
      'Organization created. It will appear in the picker shortly.'
    );
    unmount();
  });

  it('drops a second tap while the create is in flight but not after the failure', async () => {
    const pending = Promise.withResolvers<{ organization: { id: string } }>();
    mocks.createMutate.mockReturnValue(pending.promise);
    const { renderer, unmount } = await mount();

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    expect(mocks.createMutate).toHaveBeenCalledTimes(1);
    expect(submitOf(renderer).props.disabled).toBe(true);

    // The lock drops the tap before `isPending` alone would.
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    expect(mocks.createMutate).toHaveBeenCalledTimes(1);

    await act(() => {
      pending.reject(new Error('boom'));
    });
    expect(statusOf(renderer).props.message).toBe('boom');
    expect(submitOf(renderer).props.disabled).toBe(false);
    unmount();
  });

  it('asks for the copy every reader gets, because a create holds no organization role', async () => {
    mocks.createMutate.mockRejectedValue(new Error('boom'));
    const { renderer, unmount } = await mount();

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    // One argument: no role is read, so the line names the owner who can change
    // a plan and offers no step.
    expect(errorCopy.lookup.mock.calls[0]).toHaveLength(1);
    unmount();
  });

  it('shows the restored name and keeps it submittable', async () => {
    formDraft.current.value = { name: 'Restored Org' };
    const { renderer, unmount } = await mount();

    // A create has no server row: the body mounts on the stored draft, so the
    // uncontrolled field's first (and only) value is the restored name.
    expect(inputOf(renderer).props.defaultValue).toBe('Restored Org');
    expect(submitOf(renderer).props.disabled).toBe(false);
    expect(formDraft.useFormDraft).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', entityKey: 'organization-create-form' })
    );
    unmount();
  });

  it('keeps the chrome with an empty disabled field while the draft loads', async () => {
    formDraft.current.kind = 'loading';
    const { renderer, unmount } = await mount();

    // The same rows as the loaded body, so nothing moves when the draft lands.
    expect(inputOf(renderer).props.defaultValue).toBe('');
    expect(inputOf(renderer).props.editable).toBe(false);
    expect(submitOf(renderer).props.disabled).toBe(true);
    unmount();
  });

  it('saves the typed name and clears the entry instead of saving an empty name', async () => {
    const { renderer, unmount } = await mount();

    await type(renderer, 'Acme');
    expect(formDraft.save).toHaveBeenLastCalledWith({ name: 'Acme' });

    await type(renderer, '');
    // An empty field is no draft: it clears the entry rather than storing ''.
    expect(formDraft.clear).toHaveBeenCalledTimes(1);
    expect(formDraft.save).not.toHaveBeenCalledWith({ name: '' });

    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });
    expect(mocks.createMutate).not.toHaveBeenCalled();
    unmount();
  });

  it('clears the draft once the create lands', async () => {
    mocks.createMutate.mockResolvedValue({ organization: { id: 'org-new' } });
    const { renderer, queryClient, unmount } = await mount();
    queryClient.setQueryData(['organizations.list'], [{ organizationId: 'org-new' }]);

    await type(renderer, 'Acme');
    await act(() => {
      handlerOf(submitOf(renderer), 'onPress')?.();
    });

    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-new');
    // The draft became the organization's record: it must not seed a later
    // create, so the completion drops it before the list refresh.
    expect(formDraft.clear).toHaveBeenCalledTimes(1);
    unmount();
  });
});
