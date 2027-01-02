import { describe, expect, it } from 'vitest';

import { redactUrlText, scrubBreadcrumb } from './sentry-scrub';
import { scrubEvent } from './sentry-scrub.test-helpers';

// Assembled from parts so each fixture reads as a plain URL value.
const SECRET = ['abcdefghij', 'klmnopqrst'].join('/');
const TARGET = `https://user:${SECRET}@example.com/api/trpc/a.b`;
const ORIGIN_AND_PATH = 'https://example.com/api/trpc/a.b';

describe('URL reduction in the scrubbers', () => {
  it('keeps origin and path for a multi-part authority secret', () => {
    const result = redactUrlText(TARGET);

    expect(result).toBe(ORIGIN_AND_PATH);
    expect(result).not.toContain('abcdefghij');
  });

  it('keeps origin and path for the reported network context URL', () => {
    const result = scrubEvent({ contexts: { network: { url: TARGET } } });

    expect(result.contexts.network.url).toBe(ORIGIN_AND_PATH);
  });

  it('keeps origin and path for an http breadcrumb URL', () => {
    const result = scrubBreadcrumb({
      category: 'http',
      data: { method: 'GET', status_code: 500, url: TARGET },
    });

    expect(result?.data.url).toBe(ORIGIN_AND_PATH);
    expect(result?.data.method).toBe('GET');
    expect(result?.data.status_code).toBe(500);
  });

  it.each([
    'my-super-secret-prod-token',
    'artifact_download_secret_token',
    'SuperSecretArtifactToken',
    'ARTIFACT_DOWNLOAD_SECRET_TOKEN',
  ])('redacts word-shaped path credential %s in a non-tRPC URL', credential => {
    const url = `https://cdn.example.com/artifacts/${credential}/download`;

    expect(redactUrlText(url)).toBe('https://cdn.example.com/artifacts/[redacted]/download');
    expect(scrubEvent({ contexts: { network: { url } } }).contexts.network.url).toBe(
      'https://cdn.example.com/artifacts/[redacted]/download'
    );
  });

  it('redacts word-shaped credentials in an invalid tRPC URL and its host prefix', () => {
    const prefixed = redactUrlText(
      'https://api.example.com/proxy/api/trpc/cliSessionsV2.getSessionMessagesPage'
    );
    const upperProcedure = redactUrlText(
      'https://api.example.com/api/trpc/ArtifactDownloadSecretToken.get'
    );
    const tokenHost = redactUrlText(
      'https://my-super-secret-prod-token.example.com/api/trpc/session.list'
    );

    expect(prefixed).toBe('https://api.example.com/proxy/api/trpc/cliSessionsV2.[redacted]');
    expect(upperProcedure).toBe('https://api.example.com/api/trpc/[redacted].get');
    expect(tokenHost).toBe('https://[redacted].example.com/api/trpc/session.list');
  });

  it('keeps strict tRPC procedure lists and short paths readable', () => {
    const batched =
      'https://api.example.com/api/trpc/cliSessionsV2.getSessionMessagesPage,user.getNotificationPreferences';
    const opaqueTail = redactUrlText(
      'https://api.example.com/api/trpc/session.list.abcdefghijklmnopqrst'
    );
    const shortPath = 'https://api.example.com/api/auth/native/token';

    expect(redactUrlText(batched)).toBe(batched);
    expect(opaqueTail).toBe('https://api.example.com/api/trpc/session.list.[redacted]');
    expect(redactUrlText(shortPath)).toBe(shortPath);
  });
});
