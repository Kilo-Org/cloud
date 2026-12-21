import { describe, expect, it } from '@jest/globals';
import { connectionModels } from './connection-models';

jest.mock('@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models', () => ({
  lookupOpenAiModelSupport: async (id: string) => {
    if (id === 'gpt-lookup-error') throw new Error('Partner key unavailable');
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
  'anthropic/non-chat-model',
  'other/model',
].map(id => ({ id, name: id }));

describe('connection model availability', () => {
  it('uses ChatGPT model support rather than guessing from the Pro suffix', async () => {
    const rows = await connectionModels('chatgpt', catalog);
    expect(rows.map(row => [row.id, row.available])).toEqual([
      ['openai/gpt-oss-20b', false],
      ['openai/gpt-served-pro', true],
      ['openai/gpt-unknown', null],
      ['openai/gpt-unserved-pro', false],
    ]);
  });

  it('keeps the other models visible when one ChatGPT availability lookup rejects', async () => {
    const rows = await connectionModels('chatgpt', [
      { id: 'openai/gpt-lookup-error', name: 'First' },
      { id: 'openai/gpt-served-pro', name: 'Second' },
    ]);
    expect(rows.map(row => [row.id, row.available])).toEqual([
      ['openai/gpt-lookup-error', null],
      ['openai/gpt-served-pro', true],
    ]);
  });

  it('lists only Claude candidates without claiming linked organization access', async () => {
    const rows = await connectionModels('claude', catalog);
    expect(rows.map(row => [row.id, row.costTracking, row.available])).toEqual([
      ['anthropic/claude-opus-5', false, undefined],
      ['anthropic/claude-opus-5-fast', false, undefined],
    ]);
  });
});
