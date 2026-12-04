import { z } from 'zod';
import { getRedisClient, type RedisClient } from '@kilocode/web-shared/lib/redis';
import { cachedPosthogQuery, posthogQuery } from './posthog-query';

jest.mock('@kilocode/web-shared/lib/redis', () => ({ getRedisClient: jest.fn() }));

beforeEach(() => {
  jest.replaceProperty(process, 'env', { ...process.env, POSTHOG_QUERY_API_KEY: 'fixture-token' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('does not dispatch an invalid credential header', async () => {
  process.env.POSTHOG_QUERY_API_KEY = 'fixture-token\r\ninvalid';
  const fetch = jest.spyOn(globalThis, 'fetch');

  await expect(posthogQuery('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'Invalid provider credential header'
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('reports a fixed transport error and keeps numeric upstream status', async () => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new Error('transport exposed fixture-token'))
    .mockResolvedValueOnce(new Response('fixture-token', { status: 403 }));

  await expect(posthogQuery('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'PostHog query request failed'
  );
  await expect(posthogQuery('fixture', 'SELECT 1')).resolves.toEqual({
    status: 'error',
    statusCode: 403,
    error: { error: 'PostHog query rejected' },
  });
  expect(fetch).toHaveBeenCalledWith(
    'https://us.posthog.com/api/projects/141915/query/',
    expect.objectContaining({
      headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
    })
  );
});

it.each(['synthetic-posthog-json-marker', '{"results":"synthetic-posthog-schema-marker"}'])(
  'rejects invalid successful responses with a fixed diagnostic',
  async body => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
    const result = posthogQuery('fixture', 'SELECT 1');
    await expect(result).rejects.toHaveProperty(
      'message',
      'PostHog query returned invalid payload'
    );
    await expect(result).rejects.not.toHaveProperty('cause');
  }
);

it('preserves valid results and provider metadata on successful queries', async () => {
  const body = { results: [[1]], columns: ['value'] };
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body));

  await expect(posthogQuery('fixture', 'SELECT 1')).resolves.toEqual({ status: 'ok', body });
});

it('uses fixed diagnostics for cached JSON and provider row validation', async () => {
  const get = jest
    .fn()
    .mockResolvedValueOnce('synthetic-posthog-cache-marker')
    .mockResolvedValue(null);
  const set = jest.fn();
  const redis: Pick<RedisClient, 'get' | 'set'> = { get, set };
  jest.mocked(getRedisClient).mockResolvedValue(redis as RedisClient);
  jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ results: [['synthetic-posthog-row-marker']] }))
    .mockResolvedValueOnce(new Response('synthetic-posthog-http-marker', { status: 403 }));

  const query = cachedPosthogQuery(z.array(z.tuple([z.number()])));
  await expect(query('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'fixture parse failed'
  );
  await expect(query('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'fixture parse failed'
  );
  await expect(query('fixture', 'SELECT 1')).rejects.toHaveProperty(
    'message',
    'fixture query failed: HTTP 403'
  );
  expect(set).not.toHaveBeenCalled();
});
