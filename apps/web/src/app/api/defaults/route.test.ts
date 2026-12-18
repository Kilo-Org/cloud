import { describe, expect, it } from '@jest/globals';
import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { GET, dynamic } from './route';

describe('GET /api/defaults', () => {
  it('is statically prerendered', () => {
    expect(dynamic).toBe('force-static');
  });

  it('returns the default model IDs with cache headers', async () => {
    const response = await GET();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe(
      'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400'
    );
    await expect(response.json()).resolves.toEqual({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  it('returns an independently consumable response per invocation', async () => {
    const first = await GET();
    const second = await GET();

    expect(first).not.toBe(second);
    await expect(first.json()).resolves.toEqual({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
    await expect(second.json()).resolves.toEqual({
      defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });
});
