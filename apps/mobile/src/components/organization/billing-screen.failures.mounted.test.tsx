// Billing screen failure contract: a rejected read renders that block's error
// card with a Retry, and the Retry refetches only the query that failed — not
// its siblings. The query layer is mocked so each block's state is driven
// directly through the screen JSX.

import {
  boundary,
  handlerOf,
  kiloPassSection,
  mount,
  onlyButton,
  queries,
  reads,
  resetBillingQueries,
  subscriptionReadout,
  texts,
} from './billing-screen.test-helpers';
import { beforeEach, describe, expect, it } from 'vitest';

import { act } from '@/test/renderer';

beforeEach(() => {
  resetBillingQueries();
});

describe('OrganizationBillingScreen failure states', () => {
  it('offers Retry when the subscription read fails, and refetches only that read', async () => {
    queries.subscription.isError = true;
    const { renderer, unmount } = await mount();

    const copy = texts(renderer);
    expect(copy).toContain('Something went wrong');
    expect(copy).toContain('Retry');

    await act(() => {
      handlerOf(onlyButton(renderer), 'onPress')?.();
    });

    expect(queries.subscription.refetch).toHaveBeenCalledTimes(1);
    expect(queries.seats.refetch).not.toHaveBeenCalled();
    expect(queries.autoTopUp.refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('offers Retry when the auto top-up read fails, and refetches only that read', async () => {
    queries.subscription.data = subscriptionReadout();
    queries.autoTopUp.isError = true;
    const { renderer, unmount } = await mount();

    const copy = texts(renderer);
    expect(copy).toContain('Retry');
    // The subscription block painted its card, so the only error card is the
    // auto top-up one, and its Retry asks that read again.
    expect(renderer.root.findAllByType('KvRow').length).toBeGreaterThan(0);

    await act(() => {
      handlerOf(onlyButton(renderer), 'onPress')?.();
    });

    expect(queries.autoTopUp.refetch).toHaveBeenCalledTimes(1);
    expect(queries.subscription.refetch).not.toHaveBeenCalled();
    expect(queries.seats.refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('hides the Kilo Pass section when the summary is refused', async () => {
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(kiloPassSection(renderer)).toBeUndefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('hides a stale top-level Kilo Pass section on permission refusal without a roster read', async () => {
    // The list entry can still say top-level after an admin moved the org under
    // a parent. The summary refuses, so the section hides without fetching the
    // member roster that the hub waits on, and the stale list is asked to
    // refresh.
    boundary.parentOrganizationId = null;
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(reads.kiloPass).toEqual({ organizationId: 'org-1', enabled: true });
    expect(reads.parentLinkCalls).toBe(0);
    expect(reads.withMembersCalls).toBe(0);
    expect(boundary.refetch).toHaveBeenCalledTimes(1);
    expect(boundary.refetch).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(kiloPassSection(renderer)).toBeUndefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('hides the section and refetches the organization list for a shaped unauthorized refusal', async () => {
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { shape: { data: { code: 'UNAUTHORIZED' } } };
    const { renderer, unmount } = await mount();

    expect(boundary.refetch).toHaveBeenCalledTimes(1);
    expect(boundary.refetch).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(kiloPassSection(renderer)).toBeUndefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('keeps the section and skips refetch when a refusal error is not the active query state', async () => {
    // A retained error from an earlier attempt is not a current refusal, so it
    // must not hide the section or refetch the list when the query is not in
    // its error state.
    queries.kiloPass.isError = false;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(reads.kiloPass).toEqual({ organizationId: 'org-1', enabled: true });
    expect(boundary.refetch).not.toHaveBeenCalled();
    expect(kiloPassSection(renderer)).toBeDefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('does not refetch the organization list for a child organization with a cached refusal', async () => {
    // After the list refreshes with the parent link, revisiting the screen can
    // still observe the prior FORBIDDEN error on the disabled summary query.
    boundary.parentOrganizationId = 'org-parent';
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(reads.kiloPass).toEqual({ organizationId: 'org-1', enabled: false });
    expect(reads.parentLinkCalls).toBe(0);
    expect(reads.withMembersCalls).toBe(0);
    expect(boundary.refetch).not.toHaveBeenCalled();
    expect(kiloPassSection(renderer)).toBeUndefined();
    unmount();
  });

  it('does not refetch the organization list for a non-billing role with a cached refusal', async () => {
    boundary.role = 'member';
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(reads.kiloPass).toEqual({ organizationId: 'org-1', enabled: false });
    expect(reads.parentLinkCalls).toBe(0);
    expect(reads.withMembersCalls).toBe(0);
    expect(boundary.refetch).not.toHaveBeenCalled();
    expect(kiloPassSection(renderer)).toBeUndefined();
    unmount();
  });

  it('hides a refused Kilo Pass section even when stale summary data is retained', async () => {
    // A refetch that is refused keeps the previously cached summary payload.
    // The stale section must still disappear rather than trust that data.
    queries.kiloPass.data = {
      state: 'unavailable',
      commercialState: null,
      processingCondition: null,
      agreement: null,
    };
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'FORBIDDEN' } };
    const { renderer, unmount } = await mount();

    expect(reads.kiloPass).toEqual({ organizationId: 'org-1', enabled: true });
    expect(boundary.refetch).toHaveBeenCalledTimes(1);
    expect(boundary.refetch).toHaveBeenCalledWith({ cancelRefetch: false });
    expect(kiloPassSection(renderer)).toBeUndefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    unmount();
  });

  it('keeps the section when an unauthorized response requires sign-out', async () => {
    // `authRequired` is the context-level sign-out signal, not a stale
    // organization refusal; the section stays so the failure offers Retry.
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'UNAUTHORIZED', authRequired: true } };
    const { renderer, unmount } = await mount();

    expect(boundary.refetch).not.toHaveBeenCalled();
    expect(kiloPassSection(renderer)).toBeDefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);
    unmount();
  });

  it('offers Retry when the Kilo Pass summary fails transiently', async () => {
    queries.kiloPass.isError = true;
    queries.kiloPass.error = { data: { code: 'INTERNAL_SERVER_ERROR' } };
    const { renderer, unmount } = await mount();

    expect(boundary.refetch).not.toHaveBeenCalled();
    expect(kiloPassSection(renderer)).toBeDefined();
    expect(renderer.root.findAllByType('Button')).toHaveLength(1);

    await act(() => {
      handlerOf(onlyButton(renderer), 'onPress')?.();
    });

    expect(queries.kiloPass.refetch).toHaveBeenCalledTimes(1);
    expect(queries.subscription.refetch).not.toHaveBeenCalled();
    expect(queries.seats.refetch).not.toHaveBeenCalled();
    expect(queries.autoTopUp.refetch).not.toHaveBeenCalled();
    unmount();
  });
});
