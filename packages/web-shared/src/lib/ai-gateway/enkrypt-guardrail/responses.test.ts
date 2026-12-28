import { describe, expect, it } from '@jest/globals';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  enkryptGuardrailRejectionResponse,
  enkryptOrganizationCreditsRequiredResponse,
} from './responses';

const block = { action: 'block', message: 'Blocked: prompt injection.' } as const;
const blockWithRevertGuidance =
  'Blocked: prompt injection. To change it, use Revert to here under your message (or /undo in the TUI).';

describe('enkryptGuardrailRejectionResponse', () => {
  it.each(['skip', 'allow', 'fail_open'] as const)('sends the request upstream on %s', action => {
    expect(enkryptGuardrailRejectionResponse('chat_completions', { action })).toBeNull();
  });

  it.each(['chat_completions', 'responses'] as const)(
    'returns an OpenAI error for a block on %s',
    async kind => {
      const response = enkryptGuardrailRejectionResponse(kind, block);

      expect(response?.status).toBe(400);
      expect(response?.headers.get('x-should-retry')).toBe('false');
      expect(await response?.json()).toEqual({
        error: {
          message: blockWithRevertGuidance,
          type: 'invalid_request_error',
          code: 'guardrail_blocked',
          param: null,
        },
        error_type: 'guardrail_blocked',
      });
    }
  );

  it('returns an Anthropic error for a block on messages', async () => {
    const response = enkryptGuardrailRejectionResponse('messages', block);

    expect(response?.status).toBe(400);
    expect(await response?.json()).toEqual({
      type: 'error',
      error: { type: 'invalid_request_error', message: blockWithRevertGuidance },
      error_type: 'guardrail_blocked',
    });
  });

  it('returns a Google error for a block on generate_content', async () => {
    const response = enkryptGuardrailRejectionResponse('generate_content', block);

    expect(response?.status).toBe(400);
    expect(response?.headers.get('x-should-retry')).toBe('false');
    expect(await response?.json()).toEqual({
      error: { code: 400, message: blockWithRevertGuidance, status: 'INVALID_ARGUMENT' },
      error_type: 'guardrail_blocked',
    });
  });

  it('returns a retryable Google error when failing closed on generate_content', async () => {
    const response = enkryptGuardrailRejectionResponse('generate_content', {
      action: 'unavailable',
      reason: 'transient',
    });

    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('1');
    expect(await response?.json()).toEqual({
      error: {
        code: 503,
        message: expect.stringContaining('could not check this request'),
        status: 'UNAVAILABLE',
      },
      error_type: 'guardrail_unavailable',
    });
  });

  it.each([
    [
      'chat_completions',
      {
        error: {
          message: expect.stringContaining('could not check this request'),
          type: 'server_error',
          code: 'guardrail_unavailable',
          param: null,
        },
        error_type: 'guardrail_unavailable',
      },
    ],
    [
      'messages',
      {
        type: 'error',
        error: {
          type: 'api_error',
          message: expect.stringContaining('could not check this request'),
        },
        error_type: 'guardrail_unavailable',
      },
    ],
  ] as const)('returns a retryable error when failing closed on %s', async (kind, body) => {
    const response = enkryptGuardrailRejectionResponse(kind, {
      action: 'unavailable',
      reason: 'transient',
    });

    expect(response?.status).toBe(503);
    expect(response?.headers.get('retry-after')).toBe('1');
    expect(response?.headers.get('x-should-retry')).toBeNull();
    expect(await response?.json()).toEqual(body);
  });

  it.each([
    ['timeout', /did not finish checking this request in time.*compact or prune/],
    ['failed', /could not check this request, so it was not sent\. Try again later\.$/],
  ] as const)(
    'tells clients not to retry automatically after a %s failure',
    async (reason, message) => {
      const response = enkryptGuardrailRejectionResponse('chat_completions', {
        action: 'unavailable',
        reason,
      });

      expect(response?.status).toBe(503);
      expect(response?.headers.get('retry-after')).toBeNull();
      expect(response?.headers.get('x-should-retry')).toBe('false');
      expect(await response?.json()).toMatchObject({
        error: { message: expect.stringMatching(message), code: 'guardrail_unavailable' },
      });
    }
  );
});

describe('enkryptOrganizationCreditsRequiredResponse', () => {
  it('links the organization and omits the free-model advice', async () => {
    const response = enkryptOrganizationCreditsRequiredResponse('org-1', -0.5);

    expect(response.status).toBe(402);
    const body = (await response.json()) as { error: { message: string } };
    expect(body).toEqual({
      error: {
        title: 'Organization Credits Required',
        message: expect.stringContaining('including on free models and BYOK requests'),
        balance: -0.5,
        buyCreditsUrl: `${APP_URL}/organizations/org-1`,
      },
      error_type: 'usage_limit_exceeded',
    });
    expect(body.error.message).not.toMatch(/switch to a free model/i);
  });
});
