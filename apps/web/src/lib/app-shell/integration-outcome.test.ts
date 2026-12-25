import { describe, expect, it } from '@jest/globals';
import { integrationOutcome } from './integration-outcome';

const options = {
  label: 'GitHub',
  successDescription: 'Kilo can now use your GitHub connection.',
};

describe('integrationOutcome', () => {
  it('returns a success outcome when success is present', () => {
    expect(integrationOutcome({ success: 'true' }, options)).toEqual({
      kind: 'success',
      title: 'GitHub connected',
      description: 'Kilo can now use your GitHub connection.',
    });
  });

  it('treats an empty success value as success', () => {
    expect(integrationOutcome({ success: '' }, options)).toEqual({
      kind: 'success',
      title: 'GitHub connected',
      description: 'Kilo can now use your GitHub connection.',
    });
  });

  it('prefers success over error', () => {
    expect(integrationOutcome({ success: 'true', error: 'denied' }, options)).toEqual({
      kind: 'success',
      title: 'GitHub connected',
      description: 'Kilo can now use your GitHub connection.',
    });
  });

  it('returns a failure outcome for a non-empty error', () => {
    expect(integrationOutcome({ error: 'denied' }, options)).toEqual({
      kind: 'failure',
      title: 'GitHub not connected',
      description:
        'The GitHub connection did not complete. Close this window and try again from the Kilo App.',
    });
  });

  it('returns null for an empty error', () => {
    expect(integrationOutcome({ error: '' }, options)).toBeNull();
  });

  it('returns null when no outcome parameters are present', () => {
    expect(integrationOutcome({}, options)).toBeNull();
  });

  it('uses the first value of repeated parameters', () => {
    expect(integrationOutcome({ error: ['denied', 'timeout'] }, options)).toEqual({
      kind: 'failure',
      title: 'GitHub not connected',
      description:
        'The GitHub connection did not complete. Close this window and try again from the Kilo App.',
    });
    expect(integrationOutcome({ success: ['', 'true'] }, options)).toEqual({
      kind: 'success',
      title: 'GitHub connected',
      description: 'Kilo can now use your GitHub connection.',
    });
  });

  it('uses the supplied success description', () => {
    expect(
      integrationOutcome(
        { success: 'true' },
        {
          label: 'Slack',
          successDescription: 'Acme can now use this Slack connection.',
        }
      )
    ).toEqual({
      kind: 'success',
      title: 'Slack connected',
      description: 'Acme can now use this Slack connection.',
    });
  });
});
