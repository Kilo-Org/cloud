import { type Part } from '@kilocode/cloud-agent-sdk';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { isolateBidiText } from '@/lib/bidi';

import { SubtaskPartRenderer } from './subtask-part-renderer';

const i18nManager = vi.hoisted(() => ({ isRTL: false }));
vi.mock('react-native', () => ({
  I18nManager: i18nManager,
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
        text.includes(
          i18n.t('agentChat.partRenderer.subtaskPrompt', {
            prompt: isolateBidiText(part.prompt),
          })
        )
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
            prompt: isolateBidiText(`${longPrompt.slice(0, 100)}...`),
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
        text.includes(
          i18n.t('agentChat.partRenderer.subtaskPrompt', {
            prompt: isolateBidiText(exactPrompt),
          })
        )
      )
    ).toBe(true);
    expect(exactTexts.some(text => text.includes(`${exactPrompt}...`))).toBe(false);

    const emojiPrompt = `${'z'.repeat(99)}\u{1F600}tail`;
    const emojiRenderer = await mountCard(makeSubtaskPart({ prompt: emojiPrompt }));
    const emojiTexts = textValues(emojiRenderer.root);
    expect(
      emojiTexts.some(text =>
        text.includes(
          i18n.t('agentChat.partRenderer.subtaskPrompt', {
            prompt: isolateBidiText(`${'z'.repeat(99)}...`),
          })
        )
      )
    ).toBe(true);
    expect(emojiTexts.some(text => text.includes('\uD83D...'))).toBe(false);
  });

  it('keeps delegated identifiers and content on the RTL start edge', async () => {
    i18nManager.isRTL = true;
    try {
      const part = makeSubtaskPart();
      const renderer = await mountCard(part);
      const textNodes = renderer.root.findAll(node => String(node.type) === 'Text');
      const nodeFor = (value: string) =>
        textNodes.find(
          node =>
            node.children.filter((child): child is string => typeof child === 'string').join('') ===
            value
        );
      const agentNode = nodeFor(part.agent);
      const descriptionNode = nodeFor(part.description);

      expect(agentNode?.props.style).toMatchObject({ direction: 'ltr', textAlign: 'right' });
      expect(descriptionNode?.props.style).toEqual({ textAlign: 'right' });
    } finally {
      i18nManager.isRTL = false;
    }
  });
});
