import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';

import {
  isManualPreviewUnavailable,
  manualPreviewPortErrorMessage,
  parseManualPreviewPort,
  previewOpenErrorMessage,
  type PreviewService,
  type PreviewState,
  selectPreviewState,
} from './session-preview-services-state';

function trpcError(code: string, message: string) {
  return Object.assign(new Error(message), { data: { code, message } });
}

const SERVICE: PreviewService = { port: 3000, name: 'web' };

describe('selectPreviewState', () => {
  it('paints the loading state while the scan is pending', () => {
    expect(selectPreviewState({ data: undefined, isError: false, isPending: true })).toEqual({
      kind: 'loading',
    });
  });

  it('paints a failed scan', () => {
    expect(selectPreviewState({ data: undefined, isError: true, isPending: false })).toEqual({
      kind: 'failed',
    });
  });

  it('paints a settled scan that carries no data as failed', () => {
    expect(selectPreviewState({ data: undefined, isError: false, isPending: false })).toEqual({
      kind: 'failed',
    });
  });

  it('paints the services a running sandbox exposes', () => {
    expect(
      selectPreviewState({
        data: { status: 'running', services: [SERVICE] },
        isError: false,
        isPending: false,
      })
    ).toEqual({ kind: 'services', services: [SERVICE] });
  });

  it('paints a running sandbox with nothing listening as empty', () => {
    expect(
      selectPreviewState({
        data: { status: 'running', services: [] },
        isError: false,
        isPending: false,
      })
    ).toEqual({ kind: 'empty' });
  });

  it.each(['not_running', 'not_ready', 'unsupported'] as const)(
    'paints a %s sandbox as unavailable',
    status => {
      expect(
        selectPreviewState({
          data: { status, services: [] },
          isError: false,
          isPending: false,
        })
      ).toEqual({ kind: 'unavailable', status });
    }
  );

  it('paints a failed refresh as failed even when the last scan was stopped', () => {
    expect(
      selectPreviewState({
        data: { status: 'not_running', services: [] },
        isError: true,
        isPending: false,
      })
    ).toEqual({ kind: 'failed' });
  });
});

describe('parseManualPreviewPort', () => {
  it.each(['1024', '5173', '65535', ' 1024 ', '0001024'])(
    'accepts the in-range base-10 port %s',
    value => {
      expect(parseManualPreviewPort(value)).toBe(Number(value.trim()));
    }
  );

  it.each([
    '',
    '   ',
    'abc',
    '3000ms',
    '80',
    '1023',
    '65536',
    '70000',
    '5173.5',
    '+5173',
    '-5173',
    '1e3',
    '0x400',
    '0b10000000000',
    'Infinity',
    'NaN',
  ])('rejects the invalid or out-of-range port %j', value => {
    expect(parseManualPreviewPort(value)).toBeNull();
  });
});

describe('manualPreviewPortErrorMessage', () => {
  it('names the worker preview range', () => {
    expect(manualPreviewPortErrorMessage()).toBe(
      i18n.t('cloudAgent.preview.manualPortRangeError', { min: 1024, max: 65535 })
    );
    expect(manualPreviewPortErrorMessage()).toContain('1024');
    expect(manualPreviewPortErrorMessage()).toContain('65535');
  });
});

describe('isManualPreviewUnavailable', () => {
  it.each(['not_running', 'unsupported'] as const)(
    'disables manual entry for a settled %s sandbox',
    status => {
      expect(isManualPreviewUnavailable({ kind: 'unavailable', status })).toBe(true);
    }
  );

  const availableStates: PreviewState[] = [
    { kind: 'loading' },
    { kind: 'failed' },
    { kind: 'unavailable', status: 'not_ready' },
    { kind: 'empty' },
    { kind: 'services', services: [SERVICE] },
  ];

  it.each(availableStates)('keeps manual entry available for $kind', state => {
    expect(isManualPreviewUnavailable(state)).toBe(false);
  });

  it('keeps manual entry available after a failed refresh of a stopped sandbox', () => {
    const state = selectPreviewState({
      data: { status: 'not_running', services: [] },
      isError: true,
      isPending: false,
    });

    expect(state).toEqual({ kind: 'failed' });
    expect(isManualPreviewUnavailable(state)).toBe(false);
  });
});

describe('previewOpenErrorMessage', () => {
  it('keeps the sign-in copy for the preview auth refusal', () => {
    const message = previewOpenErrorMessage(
      trpcError('UNAUTHORIZED', 'Sign in again to open this preview')
    );

    expect(message).toBe(i18n.t('login.sessionEnded'));
    expect(message).not.toBe('Sign in again to open this preview');
  });

  it('keeps the catalog copy for a known organization trial refusal', () => {
    const message = previewOpenErrorMessage(
      trpcError('FORBIDDEN', ORGANIZATION_TRIAL_EXPIRED_MESSAGE)
    );

    expect(message).toBe(i18n.t('common.organizationTrialEnded'));
    expect(message).not.toBe(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
  });

  it('falls back to the localized generic message for an unclassified diagnostic', () => {
    const message = previewOpenErrorMessage(trpcError('INTERNAL_SERVER_ERROR', 'database blew up'));

    expect(message).toBe(i18n.t('common.somethingWentWrong'));
    expect(message).not.toContain('database blew up');
  });

  it('falls back to the localized generic message for a transport failure', () => {
    const message = previewOpenErrorMessage(new Error('Network request failed'));

    expect(message).toBe(i18n.t('common.somethingWentWrong'));
    expect(message).not.toContain('Network request failed');
  });
});
