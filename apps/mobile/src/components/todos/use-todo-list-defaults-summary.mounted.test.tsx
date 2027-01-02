import { createElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTodoListDefaultsSummary } from '@/components/todos/use-todo-list-defaults-summary';
import { i18n } from '@/i18n';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

type SummaryList = {
  organizationId: string | null;
  gitUrl: string | null;
  mode: string | null;
  model: string | null;
};

const world = vi.hoisted(() => ({
  requests: [] as string[],
}));

vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: () => Promise.resolve('token'),
}));
vi.mock('@/lib/auth/uts-gateway', () => ({
  fetchPersonalGatewayModels: () => fetch('https://api.example.com/api/v1/models'),
}));
vi.mock('@/lib/auth/uts-config', () => ({
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'https://example.test',
    scopes: [],
    unattestedLoopback: false,
  }),
  MOBILE_SCOPES: [],
  ORGANIZATIONS_SCOPE: 'kilo-api:organizations.read',
  PROFILE_SCOPE: 'kilo-api:profile.read',
  GATEWAY_SCOPE: 'kilo-gateway:inference',
}));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: () => Promise.resolve('token') }));

const summaryRead: { current: { value: string | null } | null } = { current: null };

function SummaryProbe({ list }: { list?: SummaryList }) {
  summaryRead.current = { value: useTodoListDefaultsSummary(list) };
  return null;
}

function StatefulSummaryProbe({
  initial,
  setList,
}: {
  initial: SummaryList;
  setList: { current: (list: SummaryList) => void };
}) {
  const [list, set] = useState<SummaryList>(initial);
  setList.current = set;
  return createElement(SummaryProbe, { list });
}

function matching(fragment: string): number {
  return world.requests.filter(url => url.includes(fragment)).length;
}

describe('useTodoListDefaultsSummary catalogue reads', () => {
  beforeEach(() => {
    world.requests.length = 0;
    summaryRead.current = null;
    vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input.toString();
      world.requests.push(url);
      return Promise.resolve(
        Response.json({ data: [{ id: 'a/model', name: 'Vendor: Example Model' }] })
      );
    });
  });

  afterEach(async () => {
    if (i18n.language !== 'en') {
      await i18n.changeLanguage('en');
    }
    vi.unstubAllGlobals();
  });

  it('makes no catalogue request while the list is undefined', async () => {
    const { unmount } = await renderWithProviders(createElement(SummaryProbe, {}));

    await act(async () => {
      await Promise.resolve();
    });
    expect(summaryRead.current?.value).toBeNull();
    expect(world.requests).toEqual([]);
    unmount();
  });

  it('formats a stored provider URL as its project path', async () => {
    const list: SummaryList = {
      organizationId: null,
      gitUrl: 'https://gitlab.com/acme/repo',
      mode: null,
      model: null,
    };
    const { unmount } = await renderWithProviders(createElement(SummaryProbe, { list }));

    expect(summaryRead.current?.value).toBe('acme/repo');
    unmount();
  });

  it('makes no catalogue request for a list without a saved model', async () => {
    const list: SummaryList = {
      organizationId: null,
      gitUrl: 'github.com/acme/repo',
      mode: 'code',
      model: null,
    };
    const { unmount } = await renderWithProviders(createElement(SummaryProbe, { list }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(summaryRead.current?.value).toBe(
      `github.com/acme/repo · ${i18n.t('agentChat.modeOptions.code')}`
    );
    expect(world.requests).toEqual([]);
    unmount();
  });

  it('reads the personal catalogue for a personal list with a saved model', async () => {
    const list: SummaryList = {
      organizationId: null,
      gitUrl: 'github.com/acme/repo',
      mode: 'code',
      model: 'a/model',
    };
    const { unmount } = await renderWithProviders(createElement(SummaryProbe, { list }));

    await waitFor(
      () =>
        matching('/api/v1/models') === 1 &&
        summaryRead.current?.value ===
          `github.com/acme/repo · ${i18n.t('agentChat.modeOptions.code')} · Example Model`
    );
    expect(world.requests).toHaveLength(1);
    unmount();
  });

  it('reads the organization catalogue for an organization list with a saved model', async () => {
    const list: SummaryList = {
      organizationId: 'org_1',
      gitUrl: 'github.com/acme/repo',
      mode: 'code',
      model: 'a/model',
    };
    const { unmount } = await renderWithProviders(createElement(SummaryProbe, { list }));

    await waitFor(
      () =>
        matching('/api/organizations/org_1/models') === 1 &&
        summaryRead.current?.value ===
          `github.com/acme/repo · ${i18n.t('agentChat.modeOptions.code')} · Example Model`
    );
    expect(world.requests).toHaveLength(1);
    expect(matching('/api/v1/models')).toBe(0);
    unmount();
  });

  it('turns the catalogue query on when a list gains a model after mount', async () => {
    const base: SummaryList = {
      organizationId: null,
      gitUrl: 'github.com/acme/repo',
      mode: 'code',
      model: null,
    };
    const setList: { current: (list: SummaryList) => void } = {
      current: () => {
        throw new Error('list not mounted');
      },
    };
    const { unmount } = await renderWithProviders(
      createElement(StatefulSummaryProbe, { initial: base, setList })
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(world.requests).toEqual([]);
    expect(summaryRead.current?.value).toBe(
      `github.com/acme/repo · ${i18n.t('agentChat.modeOptions.code')}`
    );

    await act(() => {
      setList.current({ ...base, model: 'a/model' });
    });
    await waitFor(
      () =>
        matching('/api/v1/models') === 1 &&
        summaryRead.current?.value ===
          `github.com/acme/repo · ${i18n.t('agentChat.modeOptions.code')} · Example Model`
    );
    expect(world.requests).toHaveLength(1);
    unmount();
  });
});
