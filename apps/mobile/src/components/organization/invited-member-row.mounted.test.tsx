import { act } from '@/test/renderer';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import { InvitedMemberRow } from './invited-member-row';

const mocks = vi.hoisted(() => ({
  showSheet: vi.fn(),
  confirm: vi.fn(),
  revoke: vi.fn(),
}));

type RowProps = Parameters<typeof InvitedMemberRow>[0];

const invite = {
  status: 'invited',
  inviteId: 'invite-1',
  email: 'a.very.long.mailbox.name@customer-domain.example.com',
  role: 'member',
  inviteDate: '2026-12-01T10:00:00.000Z',
  emailStatus: 'failed',
} as unknown as RowProps['invite'];

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  Share: { share: vi.fn() },
}));
vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: mocks.showSheet }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, dialog: null }),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The cue itself is a shared icon wrapper with its own direction rules; the row
// suite asserts where it appears, not how the glyph is drawn.
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/organization/member-row', () => ({ roleLabel: () => 'Member' }));
vi.mock('@/components/organization/invited-member-row-state', () => ({
  emailStatusLabel: (status: string) => (status === 'failed' ? 'Email failed' : null),
  invitedMemberActionOptions: () => [
    'Share invite link',
    'Resend invite',
    'Revoke invitation',
    'Cancel',
  ],
  useResendInvite: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/lib/hooks/use-organization-mutations', () => ({
  useOrganizationMutations: () => ({ deleteInvite: { mutate: mocks.revoke } }),
}));
vi.mock('@/lib/hooks/use-themed-action-sheet', () => ({ useThemedActionSheetOptions: () => ({}) }));

const mounted: RenderWithProvidersResult[] = [];

async function renderRow(overrides: Partial<RowProps> = {}) {
  const view = await renderWithProviders(
    createElement(InvitedMemberRow, {
      invite,
      canManage: true,
      organizationId: 'org-1',
      ...overrides,
    })
  );
  mounted.push(view);
  return view;
}

function hosts(rendered: RenderWithProvidersResult, type: string) {
  return rendered.renderer.root.findAll(node => String(node.type) === type);
}

beforeEach(() => {
  mocks.showSheet.mockClear();
});

afterEach(() => {
  for (const view of mounted.splice(0)) {
    view.unmount();
  }
});

describe('InvitedMemberRow', () => {
  it('keeps both ends of a long address visible', async () => {
    const rendered = await renderRow();
    const email = hosts(rendered, 'Text').find(node => node.props.children === invite.email);

    expect(email?.props.numberOfLines).toBe(1);
    expect(email?.props.ellipsizeMode).toBe('middle');
  });

  it('cues a manageable row as one whose actions open, and names the invite in the sheet', async () => {
    const rendered = await renderRow();

    expect(hosts(rendered, 'RowChevron')).toHaveLength(1);
    const row = hosts(rendered, 'Pressable').at(0);
    if (!row) {
      throw new Error('missing pressable row');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });

    // The row truncates the address, so the actions name it in full.
    expect(mocks.showSheet).toHaveBeenCalledOnce();
    expect(mocks.showSheet.mock.calls[0]?.[0]).toMatchObject({ title: invite.email });
  });

  it('leaves a read-only row without the cue and without a press', async () => {
    const rendered = await renderRow({ canManage: false });

    expect(hosts(rendered, 'RowChevron')).toHaveLength(0);
    expect(hosts(rendered, 'Pressable')).toHaveLength(0);
    expect(hosts(rendered, 'Text').some(node => node.props.children === invite.email)).toBe(true);
  });
});
