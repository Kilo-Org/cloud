import { type Part } from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';

import { SubtaskPartRenderer } from './subtask-part-renderer';

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

type SubtaskPart = Extract<Part, { type: 'subtask' }>;

function makeSubtaskPart(overrides: Partial<SubtaskPart> = {}): SubtaskPart {
  return {
    id: 'subtask-part',
    sessionID: 's1',
    messageID: 'm1',
    type: 'subtask',
    agent: 'explore',
    description: 'Check how Tokyo time is represented',
    prompt: 'Inspect the time zone database.',
    ...overrides,
  };
}

async function mountCard(part: SubtaskPart): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  await act(async () => {
    await Promise.resolve();
    holder.current = TestRenderer.create(createElement(SubtaskPartRenderer, { part }));
  });
  if (!holder.current) {
    throw new Error('renderer was not created');
  }
  return holder.current;
}

function textValues(root: TestRenderer.ReactTestInstance): string[] {
  return root
    .findAll(node => String(node.type) === 'Text')
    .map(node =>
      node.children.filter((child): child is string => typeof child === 'string').join('')
    );
}

describe('SubtaskPartRenderer mounted', () => {
  it('renders the label, delegated agent, description, and prompt', async () => {
    const part = makeSubtaskPart();
    const renderer = await mountCard(part);

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.partRenderer.subtask'));
    expect(texts).toContain('explore');
    expect(texts).toContain(part.description);
    expect(
      texts.some(text =>
        text.includes(i18n.t('agentChat.partRenderer.subtaskPrompt', { prompt: part.prompt }))
      )
    ).toBe(true);
  });

  it('omits empty description and prompt fields', async () => {
    const renderer = await mountCard(makeSubtaskPart({ description: '', prompt: '' }));

    const texts = textValues(renderer.root);
    expect(texts).toContain(i18n.t('agentChat.partRenderer.subtask'));
    expect(texts).toContain('explore');
    expect(texts).toHaveLength(2);
  });

  it('bounds long prompts while leaving an exact 100-character prompt whole', async () => {
    const longPrompt = 'x'.repeat(150);
    const longRenderer = await mountCard(makeSubtaskPart({ prompt: longPrompt }));
    const longTexts = textValues(longRenderer.root);
    expect(
      longTexts.some(text =>
        text.includes(
          i18n.t('agentChat.partRenderer.subtaskPrompt', {
            prompt: `${longPrompt.slice(0, 100)}...`,
          })
        )
      )
    ).toBe(true);
    expect(longTexts.some(text => text.includes(longPrompt))).toBe(false);

    const exactPrompt = 'y'.repeat(100);
    const exactRenderer = await mountCard(makeSubtaskPart({ prompt: exactPrompt }));
    const exactTexts = textValues(exactRenderer.root);
    expect(
      exactTexts.some(text =>
        text.includes(i18n.t('agentChat.partRenderer.subtaskPrompt', { prompt: exactPrompt }))
      )
    ).toBe(true);
  });
});
