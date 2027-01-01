import { describe, expect, it } from 'vitest';

import {
  diagnosticMessageAcrossRpc,
  expoReceiptErrorLabel,
  toDiagnosticError,
} from './diagnostic-error';

describe('diagnostic labels', () => {
  it('keeps an inner stage label when an outer stage reduces the failure again', () => {
    const inner = toDiagnosticError('activity_token_cleanup', new Error('token abc'));

    expect(toDiagnosticError('glanceable_refresh', inner).message).toBe(
      'notifications_activity_token_cleanup_failed (Error)'
    );
  });

  it('labels a thrown non-error value without copying it', () => {
    expect(toDiagnosticError('receipt_check', 'token abc').message).toBe(
      'notifications_receipt_check_failed (non_error)'
    );
  });

  it.each([
    ['bare', ''],
    ['with the class name Workers RPC folds in', 'NotificationDiagnosticError: '],
  ])('keeps an exact label that crossed the Durable Object RPC boundary (%s)', (_label, prefix) => {
    const label = 'notifications_expo_send_failed (Error; expo_code=UNAUTHORIZED; status=401)';

    expect(diagnosticMessageAcrossRpc('glanceable_refresh', new Error(`${prefix}${label}`))).toBe(
      label
    );
  });

  it.each([
    'notifications_expo_send_failed (Error) token abc',
    'notifications_unknown_stage_failed (Error)',
    'notifications_expo_send_failed (Error; status=500)',
    'Failed query: delete from "user_activity_tokens" params: abc',
    'Error: notifications_expo_send_failed (Error)',
    'token abc NotificationDiagnosticError: notifications_expo_send_failed (Error)',
    'NotificationDiagnosticError: NotificationDiagnosticError: notifications_expo_send_failed (Error)',
    'NotificationDiagnosticError:notifications_expo_send_failed (Error)',
  ])('reduces any other RPC error message: %s', message => {
    const reduced = diagnosticMessageAcrossRpc('glanceable_refresh', new Error(message));

    expect(reduced).toBe('notifications_glanceable_refresh_failed (Error)');
    expect(reduced).not.toContain('abc');
  });

  it('reduces receipt error codes to the documented Expo codes', () => {
    expect(expoReceiptErrorLabel('InvalidCredentials')).toBe('InvalidCredentials');
    expect(expoReceiptErrorLabel('ExponentPushToken[abc]')).toBe('other');
    expect(expoReceiptErrorLabel(undefined)).toBe('none');
  });

  it('labels unrecognized session card delivery rejections with the delivery stage', () => {
    expect(diagnosticMessageAcrossRpc('session_card_delivery', new Error('secret abc'))).toBe(
      'notifications_session_card_delivery_failed (Error)'
    );
  });

  it('uses the internal dispatch push stage for unrecognized rejections', () => {
    expect(diagnosticMessageAcrossRpc('internal_dispatch_push', new Error('secret abc'))).toBe(
      'notifications_internal_dispatch_push_failed (Error)'
    );
    expect(
      diagnosticMessageAcrossRpc(
        'internal_dispatch_push',
        new Error(
          'NotificationDiagnosticError: notifications_expo_send_failed (TypeError; status=403)'
        )
      )
    ).toBe('notifications_expo_send_failed (TypeError; status=403)');
  });
});
