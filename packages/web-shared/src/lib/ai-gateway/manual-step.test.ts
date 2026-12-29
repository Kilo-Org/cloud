import assert from 'node:assert/strict';
import { test } from '@jest/globals';
import { manualStep } from './manual-step';

test('keeps the first step and a tool follow-up in separate identity namespaces', () => {
  const first = { messages: [{ role: 'user', content: 'synthetic request' }] };
  assert.deepEqual(manualStep('chat_completions', first, 'turn-a'), {
    stepKind: 'first_step',
    clientRequestId: 'turn-a',
  });
  assert.equal(manualStep('chat_completions', first, null), null);
  const followUp = {
    messages: [
      ...first.messages,
      { role: 'assistant', tool_calls: [{ id: 'call_example' }] },
      { role: 'tool', tool_call_id: 'call_example' },
    ],
  };
  assert.deepEqual(manualStep('chat_completions', followUp, 'turn-a'), {
    stepKind: 'tool_follow_up',
    api: 'chat_completions',
    assistantIndex: 1,
    ids: ['call_example'],
  });
});

test('skips ambiguous or unsupported tool identities', () => {
  assert.equal(
    manualStep(
      'responses',
      { input: [{ type: 'function_call_output', call_id: 'call_example' }] },
      'turn-a'
    ),
    null
  );
  assert.equal(
    manualStep(
      'chat_completions',
      {
        messages: [
          { role: 'assistant', tool_calls: [{ id: 'call_1' }] },
          { role: 'tool', tool_call_id: 'call_1' },
        ],
      },
      'turn-a'
    ),
    null
  );
  assert.equal(manualStep('generate_content', { contents: [] }, 'turn-a'), null);
});
