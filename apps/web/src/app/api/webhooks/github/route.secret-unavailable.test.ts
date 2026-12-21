import crypto from 'crypto';
import { after, NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getBot } from '@/lib/bot';
import { observeWatchPrWebhook } from '@/lib/cloud-agent/watch-pr-webhook';
import {
  claimGitHubInstallationDelivery,
  completeGitHubInstallationDelivery,
  isSharedGitHubInstallation,
} from '@/lib/integrations/db/github-installations';
import { handleInstallationRepositories } from '@/lib/integrations/platforms/github/webhook-handlers';
import { POST as standard } from './route';
import { POST as lite } from '../github-lite/route';

// Bypass the Jest alias that accepts every signature.
jest.mock('@/lib/integrations/platforms/github/adapter', () =>
  jest.requireActual('../../../../lib/integrations/platforms/github/adapter')
);
jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('@/lib/bot', () => ({ getBot: jest.fn() }));
jest.mock('@/lib/cloud-agent/watch-pr-webhook', () => ({ observeWatchPrWebhook: jest.fn() }));
jest.mock('@/lib/integrations/github/runtime-authorization', () => ({
  assertGitHubInstallationRuntimeAuthorized: jest.fn(),
}));
jest.mock('@/lib/integrations/db/github-installations', () => ({
  isSharedGitHubInstallation: jest.fn(async () => true),
  claimGitHubInstallationDelivery: jest.fn(async () => ({
    status: 'claimed',
    githubInstallationId: 'installation',
  })),
  completeGitHubInstallationDelivery: jest.fn(),
  releaseGitHubInstallationDelivery: jest.fn(),
}));
jest.mock('@/lib/integrations/platforms/github/webhook-handlers', () => ({
  handleInstallationRepositories: jest.fn(async () => Response.json({ processed: true })),
}));

function secretError(reason: string, retryable: boolean) {
  return Object.assign(new Error('private upstream details'), {
    name: 'SecretUnavailableError',
    reason,
    retryable,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe.each([
  { route: 'github', post: standard, current: 'GITHUB_APP_WEBHOOK_SECRET' },
  { route: 'github-lite', post: lite, current: 'GITHUB_LITE_APP_WEBHOOK_SECRET' },
])('$route signature secrets', ({ route, post, current }) => {
  const previous = `${current}_PREVIOUS`;
  const body = JSON.stringify({ action: 'added', installation: { id: 98765 } });

  function deliver(key: string) {
    const signature = crypto.createHmac('sha256', key).update(body).digest('hex');
    return post(
      new NextRequest(`https://app.example.com/api/webhooks/${route}`, {
        method: 'POST',
        body,
        headers: {
          'x-github-delivery': 'same-delivery',
          'x-github-event': 'installation_repositories',
          'x-hub-signature-256': `sha256=${signature}`,
        },
      })
    );
  }

  it.each([
    { name: current, key: 'active' },
    { name: previous, key: 'old' },
  ])('returns 503 for $name, then accepts redelivery', async ({ name, key }) => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    let unavailable = true;
    installServerSecretRead(async requested => {
      if (requested === name && unavailable) throw secretError('unavailable', true);
      if (requested === current) return 'active';
      if (requested === previous) return 'old';
      throw new Error('Unexpected secret');
    });
    try {
      const response = await deliver(key);
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('30');
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'TEMPORARILY_UNAVAILABLE' });
      expect(observeWatchPrWebhook).not.toHaveBeenCalled();
      expect(isSharedGitHubInstallation).not.toHaveBeenCalled();
      expect(claimGitHubInstallationDelivery).not.toHaveBeenCalled();
      expect(completeGitHubInstallationDelivery).not.toHaveBeenCalled();
      expect(handleInstallationRepositories).not.toHaveBeenCalled();
      expect(after).not.toHaveBeenCalled();
      expect(getBot).not.toHaveBeenCalled();

      unavailable = false;
      const recovered = await deliver(key);
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toEqual({ processed: true });
      expect(claimGitHubInstallationDelivery).toHaveBeenCalledTimes(1);
      expect(handleInstallationRepositories).toHaveBeenCalledTimes(1);
      expect(completeGitHubInstallationDelivery).toHaveBeenCalledWith({
        githubInstallationId: 'installation',
        deliveryId: 'same-delivery',
      });
      expect(after).toHaveBeenCalledTimes(route === 'github' ? 1 : 0);
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it.each([
    { reason: 'unavailable', retryable: false },
    { reason: 'denied', retryable: true },
  ])('keeps 500 for $reason with retryable=$retryable', async ({ reason, retryable }) => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => {
      throw secretError(reason, retryable);
    });
    try {
      const response = await deliver('active');
      expect(response.status).toBe(500);
      expect(await response.text()).toBe('Internal Server Error');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it.each(['unconfigured', 'invalid', 'missing previous'])('keeps 401 for %s', async mode => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async name => {
      if (mode === 'unconfigured') return '';
      if (name === current) return 'active';
      if (mode === 'missing previous') throw secretError('missing', false);
      return 'old';
    });
    try {
      const response = await deliver('wrong');
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Unauthorized');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });
});
