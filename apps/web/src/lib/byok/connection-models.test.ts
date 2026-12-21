import { describe, expect, it } from '@jest/globals';
import { connectionModels } from './connection-models';

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  lookupOpenAiModelSupport: async (id: string) => {
    if (id === 'gpt-unknown') return null;
    return id !== 'gpt-unserved-pro';
  },
}));

const catalog = [
  'openai/gpt-served-pro',
  'openai/gpt-unserved-pro',
  'openai/gpt-unknown',
  'openai/gpt-oss-20b',
  'anthropic/claude-opus-5',
  'anthropic/claude-opus-5-fast',
  'other/model',
].map(id => ({ id, name: id }));

describe('connection model warnings', () => {
  it('uses ChatGPT model support rather than guessing from the Pro suffix', async () => {
    const rows = await connectionModels('chatgpt', catalog);
    expect(rows.map(row => [row.id, row.warning])).toEqual([
      ['openai/gpt-oss-20b', 'Not supported by ChatGPT'],
      ['openai/gpt-served-pro', undefined],
      ['openai/gpt-unknown', 'Could not verify ChatGPT support'],
      ['openai/gpt-unserved-pro', 'Not supported by ChatGPT'],
    ]);
  });

  it('flags Claude Fast as unverified without claiming it is rejected', async () => {
    const rows = await connectionModels('claude', catalog);
    expect(rows.map(row => [row.id, row.costTracking, row.warning])).toEqual([
      ['anthropic/claude-opus-5', 'unavailable', undefined],
      ['anthropic/claude-opus-5-fast', 'unavailable', 'Fast mode support is unverified'],
    ]);
  });
});
