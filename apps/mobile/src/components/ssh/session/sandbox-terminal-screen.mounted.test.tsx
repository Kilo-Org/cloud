import { CLOUD_AGENT_CONNECTION_ID } from '@kilocode/app-shared/cloud-agent';
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { rememberUserSessionTitle } from '@/components/agents/session-detail-rename-state';
import { __resetUserSessionTitlesForTests } from '@/components/agents/session-user-titles';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { SandboxTerminalScreen } from './sandbox-terminal-screen';

type ActiveRow = {
  id: string;
  title: string;
  connectionId: string;
  cloudAgentSessionId?: string;
  organizationId?: string | null;
};

type TerminalOptions = {
  cloudAgentSessionId: string;
  organizationId?: string;
};

type ActiveSessionsData = { sessions: ActiveRow[] };
type ActiveSessionsSelector = (data: ActiveSessionsData) => ActiveRow | undefined;
type ActiveSessionsOptions = {
  organizationId?: string | null;
  select?: ActiveSessionsSelector;
};

const state = vi.hoisted(() => ({
  activeSessions: { data: { sessions: [] as ActiveRow[] } },
  activeSessionsOptions: undefined as ActiveSessionsOptions | undefined,
  terminalOptions: undefined as TerminalOptions | undefined,
  organization: { organizationId: null as string | null },
}));

vi.mock('@/lib/active-sessions-live', async () => {
  const shared = await import('@kilocode/app-shared/cloud-agent');
  return { CLOUD_AGENT_CONNECTION_ID: shared.CLOUD_AGENT_CONNECTION_ID };
});
vi.mock('@/lib/active-sessions-query', () => ({
  useActiveSessions: (options?: ActiveSessionsOptions) => {
    state.activeSessionsOptions = options;
    return {
      data: options?.select ? options.select(state.activeSessions.data) : state.activeSessions.data,
    };
  },
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => state.organization,
}));
vi.mock('@/lib/ssh/cloud-agent/use-sandbox-terminal', () => ({
  useSandboxTerminal: (options: { cloudAgentSessionId: string; organizationId?: string }) => {
    state.terminalOptions = options;
    return { sourceId: null, state: { kind: 'connecting' }, retry: vi.fn() };
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: object) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-keyboard-controller', () => ({
  KeyboardAvoidingView: (props: Record<string, unknown>) =>
    createElement('KeyboardAvoidingView', props, props.children as ReactNode),
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: Record<string, unknown>) => createElement('ScreenHeader', props),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: Record<string, unknown>) =>
    createElement('EmptyState', props, props.action as ReactNode),
  StateAction: (props: Record<string, unknown>) => createElement('StateAction', props),
}));
vi.mock('@/components/ssh/snippets/snippets-sheet', () => ({ SnippetsSheet: 'SnippetsSheet' }));
vi.mock('@/components/ssh/session/ssh-session-notice', () => ({
  SshSessionNotice: 'SshSessionNotice',
}));
vi.mock('@/components/ssh/session/terminal-key-bar', () => ({ TerminalKeyBar: 'TerminalKeyBar' }));
vi.mock('@/components/ssh/session/terminal-input', () => ({
  blurShell: vi.fn(),
  sendToShell: vi.fn(),
}));
vi.mock('@/components/ssh/session/terminal-paste', () => ({
  useTerminalPaste: () => ({ sheet: null, pasteFromClipboard: vi.fn() }),
}));
vi.mock('@/components/ssh/session/terminal-surface', () => ({
  TerminalSurface: 'TerminalSurface',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
}));
vi.mock('@/components/ui/icons', () => ({
  RefreshCw: 'RefreshCw',
  Terminal: 'Terminal',
  WifiOff: 'WifiOff',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/hooks/use-terminal-font-size', () => ({
  useTerminalFontSize: () => ({ fontSize: 14, setFontSize: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#000', background: '#fff' }),
}));

let mounted: ReactTestRenderer | null = null;

function row(id: string, extra: Partial<ActiveRow> = {}): ActiveRow {
  return {
    id,
    title: `Title ${id}`,
    connectionId: CLOUD_AGENT_CONNECTION_ID,
    cloudAgentSessionId: `cloud-${id}`,
    ...extra,
  };
}

beforeEach(() => {
  __resetUserSessionTitlesForTests();
  state.activeSessions = { data: { sessions: [] } };
  state.activeSessionsOptions = undefined;
  state.terminalOptions = undefined;
  state.organization = { organizationId: null };
});

afterEach(() => {
  act(() => {
    mounted?.unmount();
  });
  mounted = null;
  __resetUserSessionTitlesForTests();
});

function renderScreen(props: {
  cloudAgentSessionId: string;
  organizationId?: string;
  sessionTitle?: string;
}): ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(<SandboxTerminalScreen {...props} />);
  });
  if (mounted === null) {
    throw new Error('Screen did not mount');
  }
  return mounted;
}

function headerTitle(renderer: ReactTestRenderer): string {
  return renderer.root.findByType('ScreenHeader').props.title as string;
}

it('follows the live active row for the header title and terminal organization scope', () => {
  state.activeSessions = {
    data: {
      sessions: [row('s1', { title: 'Live title', organizationId: 'live-org' })],
    },
  };
  const renderer = renderScreen({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'route-org',
    sessionTitle: 'Route title',
  });

  expect(state.activeSessionsOptions?.organizationId).toBeNull();
  expect(state.activeSessionsOptions?.select).toBeTypeOf('function');
  expect(headerTitle(renderer)).toBe('Live title');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'live-org',
  });

  state.activeSessions = {
    data: {
      sessions: [row('s1', { title: 'Renamed live', organizationId: 'renamed-org' })],
    },
  };
  act(() => {
    renderer.update(
      <SandboxTerminalScreen
        cloudAgentSessionId="cloud-s1"
        organizationId="route-org"
        sessionTitle="Route title"
      />
    );
  });

  expect(headerTitle(renderer)).toBe('Renamed live');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'renamed-org',
  });
});

it('falls back to route props when no live row exists and uses the unnamed fallback', () => {
  let renderer = renderScreen({
    cloudAgentSessionId: 'cloud-missing',
    organizationId: 'route-org',
    sessionTitle: 'Route title',
  });
  expect(headerTitle(renderer)).toBe('Route title');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-missing',
    organizationId: 'route-org',
  });

  act(() => {
    mounted?.unmount();
  });
  renderer = renderScreen({
    cloudAgentSessionId: 'cloud-missing',
  });
  expect(headerTitle(renderer)).toBe('ssh.sandboxes.unnamed');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-missing',
    organizationId: undefined,
  });
});

it('matches the live-sync scope over the route organization scope', () => {
  state.organization = { organizationId: 'selected-org' };
  state.activeSessions = {
    data: {
      sessions: [row('s1', { title: 'Live title', organizationId: 'selected-org' })],
    },
  };
  const renderer = renderScreen({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'route-org',
    sessionTitle: 'Route title',
  });

  expect(state.activeSessionsOptions?.organizationId).toBe('selected-org');
  expect(state.activeSessionsOptions?.select).toBeTypeOf('function');
  expect(headerTitle(renderer)).toBe('Live title');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'selected-org',
  });
});

it('uses the unnamed fallback for a live placeholder title and repaints on user-title revision', () => {
  const placeholder = 'New session - 2026-09-22T02:05:22.778Z';
  state.activeSessions = {
    data: { sessions: [row('s1', { title: placeholder, organizationId: null })] },
  };
  const renderer = renderScreen({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'route-org',
    sessionTitle: 'Route title',
  });

  expect(headerTitle(renderer)).toBe('ssh.sandboxes.unnamed');
  expect(state.terminalOptions).toEqual({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: undefined,
  });

  act(() => {
    rememberUserSessionTitle('s1', placeholder);
  });
  expect(headerTitle(renderer)).toBe(placeholder);
});

it('selects the matching live row by reference with a stable selector callback', () => {
  const matching = row('s1', { title: 'Live title', organizationId: 'live-org' });
  const unrelated = row('s2', { title: 'Unrelated' });
  state.activeSessions = { data: { sessions: [unrelated, matching] } };
  const renderer = renderScreen({
    cloudAgentSessionId: 'cloud-s1',
    organizationId: 'route-org',
    sessionTitle: 'Route title',
  });

  const selector = state.activeSessionsOptions?.select;
  expect(selector).toBeTypeOf('function');
  expect(selector?.(state.activeSessions.data)).toBe(matching);

  // Unrelated rows changing their identity must not change the selected row.
  state.activeSessions = {
    data: { sessions: [row('s2', { title: 'Unrelated updated' }), matching] },
  };
  act(() => {
    renderer.update(
      <SandboxTerminalScreen
        cloudAgentSessionId="cloud-s1"
        organizationId="route-org"
        sessionTitle="Route title"
      />
    );
  });
  expect(state.activeSessionsOptions?.select).toBe(selector);
  expect(selector?.(state.activeSessions.data)).toBe(matching);

  // The predicate requires both the cloud-agent connection and session id.
  expect(
    selector?.({
      sessions: [
        row('s1', { connectionId: 'other-connection' }),
        row('s3', { cloudAgentSessionId: 'cloud-other' }),
      ],
    })
  ).toBeUndefined();

  // A changed matching row selects the new cached row reference.
  const renamed = row('s1', { title: 'Renamed live', organizationId: 'renamed-org' });
  state.activeSessions = { data: { sessions: [renamed] } };
  expect(selector?.(state.activeSessions.data)).toBe(renamed);
});
