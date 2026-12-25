import { describe, expect, it } from '@jest/globals';
import { resolveAppShellIntegrationOutcome } from './integration-outcome';

describe('resolveAppShellIntegrationOutcome', () => {
  it('maps personal success copy', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: { success: '1' },
      })
    ).toEqual({
      kind: 'success',
      title: 'Slack connected',
      description: 'Kilo can now use your Slack connection.',
    });
  });

  it('maps organization success copy when an organization name is provided', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: { success: '1' },
        organizationName: 'Acme',
      })
    ).toEqual({
      kind: 'success',
      title: 'Slack connected',
      description: 'Acme can now use this Slack connection.',
    });
  });

  it('treats a defined but empty success parameter as success', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: { success: '' },
      })
    ).toEqual({
      kind: 'success',
      title: 'Slack connected',
      description: 'Kilo can now use your Slack connection.',
    });
  });

  it('maps a non-empty error to failure copy', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'github',
        search: { error: 'denied' },
      })
    ).toEqual({
      kind: 'failure',
      title: 'GitHub not connected',
      description:
        'The GitHub connection did not complete. Close this window and try again from the Kilo App.',
    });
  });

  it('lets success win when both success and error are present', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: { success: '1', error: 'denied' },
      })
    ).toEqual({
      kind: 'success',
      title: 'Slack connected',
      description: 'Kilo can now use your Slack connection.',
    });
  });

  it('returns null when no outcome parameter is present', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: {},
      })
    ).toBeNull();
  });

  it('returns null for an empty error without success', () => {
    expect(
      resolveAppShellIntegrationOutcome({
        platform: 'slack',
        search: { error: '' },
      })
    ).toBeNull();
  });
});
