/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked modules and the component are required after the mocks register. */
import type * as ReactModule from 'react';
import type * as ReactDomServerModule from 'react-dom/server';
import type { AcceptInviteState } from './actions';
import type { AcceptInviteConfirmation as AcceptInviteConfirmationType } from './AcceptInviteConfirmation';

type ActionState = [AcceptInviteState | null, (formData: FormData) => void, boolean];

let mockActionState: ActionState = [null, () => {}, false];

jest.mock('./actions', () => ({
  acceptInviteAction: jest.fn(),
}));

jest.mock('@/lib/auth/browser-sign-out', () => ({
  signOutBrowser: jest.fn(async () => undefined),
  useBrowserSessionMode: () => 'uts',
  useBrowserSignOut: () => jest.fn(async () => true),
}));

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof ReactModule;
  return {
    ...actual,
    useActionState: () => mockActionState,
  };
});

const React = require('react') as typeof ReactModule;
const { renderToStaticMarkup } = require('react-dom/server') as typeof ReactDomServerModule;
const { AcceptInviteConfirmation } = require('./AcceptInviteConfirmation') as {
  AcceptInviteConfirmation: typeof AcceptInviteConfirmationType;
};

Object.assign(globalThis, { React });

const props = {
  token: 'invite-token',
  callbackPath: '/users/accept-invite/invite-token',
  userId: 'user-1',
  email: 'person@example.test',
};

function render() {
  return renderToStaticMarkup(React.createElement(AcceptInviteConfirmation, props));
}

describe('AcceptInviteConfirmation', () => {
  it('announces a failed acceptance with an alert and a focusable heading', () => {
    mockActionState = [{ status: 'error', requiresSso: false, userId: 'user-1' }, () => {}, false];

    const html = render();

    expect(html).toContain('role="alert"');
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('Invitation Error');
  });

  it('renders sign-out as a secondary action beside the primary acceptance action', () => {
    mockActionState = [null, () => {}, false];

    const html = render();

    expect(html).toContain('bg-secondary');
    expect(html).toContain('Accept invitation');
  });

  it('keeps both actions disabled while acceptance is pending', () => {
    mockActionState = [null, () => {}, true];

    const html = render();

    expect(html.match(/disabled=""/g)).toHaveLength(2);
  });
});
