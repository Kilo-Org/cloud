import { describe, expect, it, vi } from 'vitest';

import { createFixtureFetch, fixtureResponse } from './pr-review-fixture-http';

describe('createFixtureFetch', () => {
  it('answers GET reads through the responder', async () => {
    const respond = vi.fn((url: string) => fixtureResponse({ url }));
    const fakeFetch = createFixtureFetch('fixture writes refused', respond);
    const url = 'https://fixture.invalid/review';
    const input = new Request(url, { method: 'GET' });

    const response = await fakeFetch(input, { method: 'GET' });

    expect(respond).toHaveBeenCalledWith(url);
    await expect(response.json()).resolves.toEqual({ result: { data: { url } } });
  });

  it('rejects non-GET writes before the responder runs', async () => {
    const respond = vi.fn(() => fixtureResponse({}));
    const fakeFetch = createFixtureFetch('fixture writes refused', respond);

    await expect(fakeFetch('https://fixture.invalid/review', { method: 'POST' })).rejects.toThrow(
      'fixture writes refused'
    );
    expect(respond).not.toHaveBeenCalled();
  });
});
