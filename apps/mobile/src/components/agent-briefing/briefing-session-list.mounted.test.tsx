import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { type BriefingReport } from '@/lib/agent-briefing';
import { act, TestRenderer } from '@/test/renderer';
import { BriefingSessionList } from './briefing-session-list';

const router = vi.hoisted(() => ({ push: vi.fn() }));
const organization = vi.hoisted(() => ({ setOrganizationId: vi.fn() }));

vi.mock('expo-router', () => ({ useRouter: () => router }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => organization,
}));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ Bot: 'Bot' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const report = {
  context: { id: 'context-org', organizationId: ORG_ID, name: 'Drain Test Org' },
  sessions: [
    {
      sessionId: 'ses_root',
      title: 'Root session',
      url: '/cloud/sessions/ses_root',
      status: null,
      sources: [],
    },
  ],
} as unknown as BriefingReport;

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => act(() => renderer?.unmount()));

function mount() {
  act(() => {
    renderer = TestRenderer.create(createElement(BriefingSessionList, { report }));
  });
  if (!renderer) {
    throw new Error('Session list did not mount');
  }
  return renderer;
}

it('pushes the organization-scoped session route without changing the global organization', () => {
  const mounted = mount();
  const row = mounted.root.findByType('ConfigureRow' as ElementType);
  const press = row.props.onPress as () => void;
  act(press);
  expect(router.push).toHaveBeenCalledWith(`/(app)/agent-chat/ses_root?organizationId=${ORG_ID}`);
  expect(organization.setOrganizationId).not.toHaveBeenCalled();
});
