import { describe, it, expect } from '@jest/globals';
import {
  claudeBillingReconnectResponse,
  claudeBillingUnavailableResponse,
  byokKiloCreditsFallbackRefusedResponse,
  byokSettingsUrl,
  chatGptReconnectResponse,
  credentialUnreadableResponse,
  kiloCreditsFallbackHint,
} from './byok-error-responses';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { ByokUnservableReason } from './providers/routing-decision';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';

describe('claudeBillingReconnectResponse', () => {
  it('points the owner at the organization billing page', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000042';
    const response = claudeBillingReconnectResponse('The connector is unusable.', organizationId);

    expect(response.status).toBe(400);
    expect(response.headers.get('retry-after')).toBeNull();
    const body = (await response.json()) as { error: string; error_type: string; message: string };
    expect(body.error_type).toBe(ProxyErrorType.byok_error);
    expect(body.message).toContain('An organization owner must link Claude billing again');
    expect(body.message).toContain(`/organizations/${organizationId}/byok`);
    expect(body.error).toBe(body.message);
  });
});

describe('claudeBillingUnavailableResponse', () => {
  it('emits the caller message as a 400, followed by the fallback setting hint', async () => {
    const message = "Claude billing is temporarily unavailable on Kilo's side.";
    const response = claudeBillingUnavailableResponse(message, false, undefined);

    expect(response.status).toBe(400);
    expect(response.headers.get('retry-after')).toBeNull();
    const body = (await response.json()) as { error: string; error_type: string; message: string };
    expect(body.error_type).toBe(ProxyErrorType.byok_error);
    expect(body.message).toBe(`${message} ${kiloCreditsFallbackHint(undefined)}`);
    expect(body.error).toBe(body.message);
  });

  it('emits the caller message as a retryable 503, followed by the fallback setting hint', async () => {
    const response = claudeBillingUnavailableResponse('Some retryable reason.', true, 'org-1');

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    const body = (await response.json()) as { error: string; message: string };
    expect(body.message).toBe(`Some retryable reason. ${kiloCreditsFallbackHint('org-1')}`);
    expect(body.error).toBe(body.message);
  });
});

describe('the Kilo-credits fallback setting hint', () => {
  it('points a personal request at the personal BYOK settings', () => {
    expect(byokSettingsUrl(undefined)).toBe(`${APP_URL}/byok`);
    expect(kiloCreditsFallbackHint(undefined)).toBe(
      `Falling back to Kilo credits is off; you can turn it on at ${APP_URL}/byok.`
    );
  });

  it('points an organization request at the organization BYOK settings for owners and admins', () => {
    expect(byokSettingsUrl('org-1')).toBe(`${APP_URL}/organizations/org-1/byok`);
    expect(kiloCreditsFallbackHint('org-1')).toBe(
      `Falling back to Kilo credits is off for this organization; an owner or admin can turn it on at ${APP_URL}/organizations/org-1/byok.`
    );
  });

  it.each([undefined, 'org-1'])(
    'is appended to the ChatGPT reconnect response for %s',
    async org => {
      const response = chatGptReconnectResponse('Your ChatGPT connection has expired.', org);

      expect(response.status).toBe(400);
      const body = (await response.json()) as {
        error: string;
        error_type: string;
        message: string;
      };
      expect(body.error_type).toBe(ProxyErrorType.byok_error);
      expect(body.message).toContain('Your ChatGPT connection has expired.');
      expect(body.message).toContain(
        `Reconnect your ChatGPT connection at ${byokSettingsUrl(org)}`
      );
      expect(body.message.endsWith(kiloCreditsFallbackHint(org))).toBe(true);
      expect(body.error).toBe(body.message);
    }
  );

  it.each(['byok', 'chatgpt'] as const)(
    'is appended to the unreadable %s credential response',
    async credential => {
      const response = credentialUnreadableResponse(credential, kiloCreditsFallbackHint('org-1'));

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('30');
      const body = (await response.json()) as { message: string; error_type: string };
      expect(body.error_type).toBe(ProxyErrorType.temporarily_unavailable);
      expect(body.message.endsWith(kiloCreditsFallbackHint('org-1'))).toBe(true);
    }
  );

  it.each(['byok', 'custom-llm'] as const)(
    'is left out of an unreadable %s response when no setting can reroute the request',
    async credential => {
      const response = credentialUnreadableResponse(credential, null);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('30');
      const body = (await response.json()) as {
        message: string;
        error: string;
        error_type: string;
      };
      expect(body.error_type).toBe(ProxyErrorType.temporarily_unavailable);
      expect(body.message).not.toContain('Falling back to Kilo credits');
      expect(body.message).not.toContain('/byok');
      expect(body.message.endsWith('contact support if this persists.')).toBe(true);
      expect(body.error).toBe(body.message);
    }
  );

  it('is appended to the Claude billing reconnect response', async () => {
    const response = claudeBillingReconnectResponse('The connector is unusable.', 'org-1');

    const body = (await response.json()) as { message: string };
    expect(body.message.endsWith(kiloCreditsFallbackHint('org-1'))).toBe(true);
  });
});

describe('byokKiloCreditsFallbackRefusedResponse', () => {
  async function body(response: Response) {
    return (await response.json()) as { error: string; error_type: string; message: string };
  }

  it.each<[string, ByokUnservableReason, string]>([
    [
      'a key the provider settings exclude',
      { route: 'byok-key', provider_id: 'vercel-ai-gateway', reason: 'provider-settings' },
      "The BYOK key for vercel-ai-gateway cannot serve this model under the request's provider settings.",
    ],
    [
      'a key whose API does not serve the model',
      { route: 'byok-key', provider_id: 'synthetic', reason: 'unsupported-api-kind' },
      'The BYOK key for synthetic does not serve this model over this API.',
    ],
    [
      'a key that cannot authenticate',
      { route: 'byok-key', provider_id: 'anthropic', reason: 'unusable-credential' },
      'The BYOK key for anthropic could not authenticate with its provider.',
    ],
    [
      'a ChatGPT connection that is not connected',
      { route: 'chatgpt', reason: 'not-connected' },
      'The ChatGPT connection is not connected. Reconnect it.',
    ],
    [
      'a ChatGPT connection that must be reconnected',
      { route: 'chatgpt', reason: 'reconnect' },
      'The ChatGPT connection must be reconnected. Reconnect it.',
    ],
    [
      'a gone shared ChatGPT connector',
      { route: 'chatgpt', reason: 'connector-gone' },
      'An owner or admin can reconnect it.',
    ],
    [
      'a Claude link that cannot bill',
      { route: 'claude-billing', reason: 'unavailable' },
      'The Claude organization link cannot bill.',
    ],
    [
      'a Claude link that must be linked again',
      { route: 'claude-billing', reason: 'reconnect' },
      'The Claude organization link must be linked again.',
    ],
  ])(
    'answers %s with a 400 byok_error naming it and both ways out',
    async (_label, reason, text) => {
      const response = byokKiloCreditsFallbackRefusedResponse([reason], 'org-1');

      expect(response.status).toBe(400);
      expect(response.headers.get('retry-after')).toBeNull();
      const result = await body(response);
      expect(result.error_type).toBe(ProxyErrorType.byok_error);
      expect(result.message).toContain(text);
      expect(result.message).toContain('The request was not sent to a model provider.');
      expect(result.message.endsWith(kiloCreditsFallbackHint('org-1'))).toBe(true);
      expect(result.error).toBe(result.message);
    }
  );

  it.each<[string, ByokUnservableReason]>([
    [
      'an undecryptable key',
      { route: 'byok-key', provider_id: 'moonshotai', reason: 'unreadable-credential' },
    ],
    ['an undecryptable ChatGPT connection', { route: 'chatgpt', reason: 'unreadable-credential' }],
    ['a ChatGPT token refresh failure', { route: 'chatgpt', reason: 'refresh-failed' }],
  ])('answers %s with a retryable 503', async (_label, reason) => {
    const response = byokKiloCreditsFallbackRefusedResponse([reason], undefined);

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('30');
    const result = await body(response);
    expect(result.error_type).toBe(ProxyErrorType.temporarily_unavailable);
    expect(result.message.endsWith(kiloCreditsFallbackHint(undefined))).toBe(true);
  });

  it('names a transient reason first, so the failure is retryable', async () => {
    const response = byokKiloCreditsFallbackRefusedResponse(
      [
        { route: 'byok-key', provider_id: 'openrouter', reason: 'provider-settings' },
        { route: 'byok-key', provider_id: 'moonshotai', reason: 'unreadable-credential' },
      ],
      undefined
    );

    expect(response.status).toBe(503);
    const result = await body(response);
    expect(result.message).toContain('The BYOK key for moonshotai could not be decrypted.');
    expect(result.message).not.toContain('openrouter');
  });

  it('names the first reason when none is transient', async () => {
    const response = byokKiloCreditsFallbackRefusedResponse(
      [
        { route: 'byok-key', provider_id: 'openrouter', reason: 'provider-settings' },
        { route: 'chatgpt', reason: 'not-connected' },
      ],
      undefined
    );

    expect(response.status).toBe(400);
    const result = await body(response);
    expect(result.message).toContain(
      "The BYOK key for openrouter cannot serve this model under the request's provider settings."
    );
    expect(result.message).not.toContain('ChatGPT');
  });

  it('answers without a reason as a non-retryable 400', async () => {
    const response = byokKiloCreditsFallbackRefusedResponse([], undefined);

    expect(response.status).toBe(400);
    expect((await body(response)).message).toContain(
      'Your BYOK configuration cannot serve this request.'
    );
  });
});
