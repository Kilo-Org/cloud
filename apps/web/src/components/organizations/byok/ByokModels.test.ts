import { describe, expect, it } from '@jest/globals';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ByokModel } from '@/lib/byok/types';
import { ByokModelsTable } from './ByokModels';

jest.mock('@/components/shared/usePreferredModels', () => ({
  usePreferredModels: () => ['openai/z', 'openai/b'],
}));

function renderTable(models: ByokModel[], subscription = false) {
  const html = renderToStaticMarkup(createElement(ByokModelsTable, { models, subscription }));
  return parseHTML(`<html><body>${html}</body></html>`).document.body;
}

describe('BYOK model table', () => {
  it('keeps preferred order, then available, unknown and unavailable models in catalog order', () => {
    const model = (name: string, available: boolean | null) => ({
      id: `openai/${name}`,
      name,
      available,
      costTracking: false,
    });
    const table = renderTable([
      model('a', false),
      model('b', true),
      model('c', null),
      model('d', true),
      model('e', true),
      model('z', true),
    ]);
    expect(Array.from(table.querySelectorAll('tbody code'), el => el.textContent)).toEqual([
      'openai/z',
      'openai/b',
      'openai/d',
      'openai/e',
      'openai/c',
      'openai/a',
    ]);
  });

  it('shows reported cost support on managed MiniMax keys without subscription fallback copy', () => {
    const table = renderTable(
      [{ id: 'minimax/minimax-m3', name: 'MiniMax M3', costTracking: true }],
      true
    );
    expect(table.querySelector('tbody tr')?.textContent).toContain('Cost tracking supported');
    expect(table.querySelector('button[aria-label="Subscription assumed"]')).toBeNull();
    expect(table.textContent).not.toContain('We assume a subscription');
  });

  it('keeps the subscription explanation when the provider does not report costs', () => {
    const table = renderTable(
      [{ id: 'zai-coding/glm-5.2', name: 'GLM-5.2', costTracking: false }],
      true
    );
    expect(table.querySelector('button[aria-label="Subscription assumed"]')).not.toBeNull();
    expect(table.textContent).toContain('We assume a subscription');
  });
});
