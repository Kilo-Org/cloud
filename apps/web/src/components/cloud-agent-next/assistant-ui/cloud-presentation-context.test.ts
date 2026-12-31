import type { MessagePartState } from '@assistant-ui/react';
import type { Part } from '../types';
import { fixtureAssistant, fixtureText } from './__fixtures__/transcript';
import { findCloudPartPresentation } from './cloud-presentation-context';
import { createCloudMessageProjector } from './message-projection';
import type { CloudMessagePresentation, CloudPartPresentation } from './presentation-types';

function textLookup(id: string): MessagePartState {
  return { type: 'text', id } as unknown as MessagePartState;
}

function toolLookup(toolCallId?: string): MessagePartState {
  return { type: 'tool-call', toolCallId } as unknown as MessagePartState;
}

function presentationPart(id: string, toolCallId?: string): CloudPartPresentation {
  const source = { type: 'text', id } as unknown as Part;
  return toolCallId === undefined
    ? { id, messageId: 'assistant-1', source }
    : { id, messageId: 'assistant-1', source, toolCallId };
}

function presentationFor(parts: readonly CloudPartPresentation[]): CloudMessagePresentation {
  return { parts } as unknown as CloudMessagePresentation;
}

describe('findCloudPartPresentation', () => {
  it('looks up tool calls by toolCallId and other parts by id', () => {
    const text = presentationPart('part-1');
    const tool = presentationPart('tool-part-2', 'tool-call-2');
    const parts = [text, tool];
    const presentation = presentationFor(parts);

    expect(findCloudPartPresentation(presentation, textLookup('part-1'))).toBe(text);
    expect(findCloudPartPresentation(presentation, toolLookup('tool-call-2'))).toBe(tool);
  });

  it('returns undefined for missing, undefined, or non-string keys', () => {
    const anonymous = presentationPart('part-1');
    const parts = [anonymous];
    const presentation = presentationFor(parts);

    expect(findCloudPartPresentation(presentation, textLookup('missing'))).toBeUndefined();
    expect(findCloudPartPresentation(presentation, toolLookup('missing'))).toBeUndefined();
    expect(findCloudPartPresentation(presentation, toolLookup(undefined))).toBeUndefined();
    expect(
      findCloudPartPresentation(presentation, {
        type: 'text',
        id: undefined,
      } as unknown as MessagePartState)
    ).toBeUndefined();
  });

  it('preserves first-match semantics for duplicate ids and toolCallIds', () => {
    const firstById = presentationPart('part-1');
    const secondById = presentationPart('part-1');
    const firstByToolCallId = presentationPart('part-2', 'tool-call-2');
    const secondByToolCallId = presentationPart('part-3', 'tool-call-2');
    const presentation = presentationFor([
      firstById,
      secondById,
      firstByToolCallId,
      secondByToolCallId,
    ]);

    expect(findCloudPartPresentation(presentation, textLookup('part-1'))).toBe(firstById);
    expect(findCloudPartPresentation(presentation, toolLookup('tool-call-2'))).toBe(
      firstByToolCallId
    );
  });

  it('invalidates cached indexes when the parts array reference changes', () => {
    const first = presentationPart('part-1');
    const second = presentationPart('part-1');
    const firstPresentation = presentationFor([first]);
    const secondPresentation = presentationFor([second]);

    expect(findCloudPartPresentation(firstPresentation, textLookup('part-1'))).toBe(first);
    expect(findCloudPartPresentation(secondPresentation, textLookup('part-1'))).toBe(second);
    expect(findCloudPartPresentation(firstPresentation, textLookup('part-1'))).toBe(first);
  });

  it('performs O(N) element reads when looking up every part of a message', () => {
    const count = 64;
    const baseParts = Array.from({ length: count }, (_, index) =>
      presentationPart(`part-${index}`, `tool-${index}`)
    );
    let elementReads = 0;
    const parts = new Proxy(baseParts, {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) elementReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const presentation = presentationFor(parts);

    for (let index = 0; index < count; index += 1) {
      expect(findCloudPartPresentation(presentation, textLookup(`part-${index}`))).toBe(
        baseParts[index]
      );
      expect(findCloudPartPresentation(presentation, toolLookup(`tool-${index}`))).toBe(
        baseParts[index]
      );
    }

    expect(elementReads).toBeLessThanOrEqual(count * 2);
    const readsAfterFirstPass = elementReads;
    for (let index = 0; index < count; index += 1) {
      findCloudPartPresentation(presentation, textLookup(`part-${index}`));
      findCloudPartPresentation(presentation, toolLookup(`tool-${index}`));
    }
    expect(elementReads).toBe(readsAfterFirstPass);
  });

  it('updates replaced tail lookups without stale entries or mutating earlier snapshots', () => {
    const project = createCloudMessageProjector();
    const prefix = fixtureText('prefix', 'Prefix');
    const firstTail = fixtureText('tail', 'First');
    const first = project({
      messages: [fixtureAssistant('assistant-1', [prefix, firstTail])],
      isStreaming: true,
    })[0];
    const firstParts = first.presentation.parts;
    expect(firstParts).toHaveLength(2);

    const secondTail = fixtureText('tail', 'Second');
    const second = project({
      messages: [fixtureAssistant('assistant-1', [prefix, secondTail])],
      isStreaming: true,
    })[0];
    const secondParts = second.presentation.parts;
    expect(secondParts[0]).toBe(firstParts[0]);
    expect(secondParts[1]).not.toBe(firstParts[1]);

    expect(findCloudPartPresentation(second.presentation, textLookup('tail'))).toBe(secondParts[1]);
    expect(findCloudPartPresentation(second.presentation, textLookup('prefix'))).toBe(
      firstParts[0]
    );
    expect(findCloudPartPresentation(first.presentation, textLookup('tail'))).toBe(firstParts[1]);
    expect(firstParts[1]?.source).toBe(firstTail);
    expect(secondParts[1]?.source).toBe(secondTail);
  });
});
