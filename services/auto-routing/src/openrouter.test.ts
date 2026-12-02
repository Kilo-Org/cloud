import { describe, expect, it } from 'vitest';
import { OPENROUTER_APP_TITLE, OPENROUTER_HTTP_REFERER, createSystemOneClient } from './openrouter';
import { stsBinding } from './test-support/sts-bundle';

describe('createSystemOneClient', () => {
  it('carries the platform key and the Next.js OpenRouter attribution headers', async () => {
    const client = await createSystemOneClient({
      STS: stsBinding({ OPENROUTER_API_KEY: 'sk-or-test' }),
    });

    expect(client).toEqual({
      apiKey: 'sk-or-test',
      attributionHeaders: {
        'HTTP-Referer': OPENROUTER_HTTP_REFERER,
        'X-Title': OPENROUTER_APP_TITLE,
      },
    });
  });
});
