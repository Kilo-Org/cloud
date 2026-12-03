import { createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { MobileSessionShell } from '@/components/managed-session-shell';
import { renderWithProviders } from '@/test/render-with-providers';

const route = vi.hoisted(() => ({ name: 'session-changes/[session-id]' }));
vi.mock('expo-router', () => ({
  Stack: Object.assign(
    ({
      screenLayout,
    }: {
      screenLayout: (props: { route: typeof route; children: ReactNode }) => ReactNode;
    }) => screenLayout({ route, children: createElement('PersonalChanges') }),
    { Screen: () => null }
  ),
}));
vi.mock('@/components/app-screen-layout', () => ({
  appScreenLayout: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/hosted-feature-unavailable', () => ({
  HostedFeatureUnavailable: () => createElement('HostedUnavailable'),
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  UserWebConnectionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/event-service-provider', () => ({
  EventServiceProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/lib/glanceable/mount', () => ({ GlanceablePublisherMount: () => null }));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: 'fixture-user', isSigningOut: false }),
}));

it('renders personal Changes in the managed shell without admitting hosted routes', async () => {
  route.name = 'session-changes/[session-id]';
  const personal = await renderWithProviders(createElement(MobileSessionShell, null, null));
  try {
    expect(personal.renderer.toJSON()).toMatchObject({ type: 'PersonalChanges' });
  } finally {
    personal.unmount();
  }

  route.name = 'agent-chat/[session-id]';
  const hosted = await renderWithProviders(createElement(MobileSessionShell, null, null));
  try {
    expect(hosted.renderer.toJSON()).toMatchObject({ type: 'HostedUnavailable' });
  } finally {
    hosted.unmount();
  }
});
