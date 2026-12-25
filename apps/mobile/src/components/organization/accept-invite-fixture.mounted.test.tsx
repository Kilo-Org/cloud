import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { AcceptInviteFixture } from './accept-invite-fixture';

const seen = vi.hoisted(() => ({ state: undefined as unknown }));

vi.mock('./accept-invite-screen', () => ({
  AcceptInviteView: (props: { state: unknown }) => {
    seen.state = props.state;
    return null;
  },
}));

function mount(state?: string): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(createElement(AcceptInviteFixture, { state }));
  });
  if (!ref.current) {
    throw new Error('fixture did not render');
  }
  return ref.current;
}

describe('AcceptInviteFixture', () => {
  it.each([
    ['confirm', { status: 'confirm' }],
    ['accepting', { status: 'accepting' }],
    ['accepted', { status: 'accepted', organizationName: 'Example Organization' }],
    ['sso-required', { status: 'sso-required' }],
    ['invalid', { status: 'invalid', reason: 'not_found' }],
    ['error', { status: 'error', retryable: true }],
  ])('renders the %s state into the shared invitation view', (state, expected) => {
    mount(state);
    expect(seen.state).toEqual(expected);
  });

  it('falls back to the confirmation state for an unknown state name', () => {
    mount('unknown');
    expect(seen.state).toEqual({ status: 'confirm' });
  });
});
