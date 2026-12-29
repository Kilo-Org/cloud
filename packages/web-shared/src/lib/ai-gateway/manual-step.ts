import type { ManualStep } from './manual-request-origin';

function field(item: unknown, name: string): unknown {
  return item && typeof item === 'object' && Object.hasOwn(item, name)
    ? Reflect.get(item, name)
    : undefined;
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function followUp(
  api: string,
  assistantIndex: number,
  calls: unknown[],
  results: unknown[]
): ManualStep | null {
  if (assistantIndex < 0 || !calls.length || !results.length) return null;
  const ids: string[] = [];
  for (const result of results) {
    if (
      typeof result !== 'string' ||
      result.length > 256 ||
      !result.trim() ||
      result.trim() !== result ||
      /^(?:[A-Za-z][A-Za-z0-9_.-]*[_.:-])?\d{1,4}$/.test(result) ||
      !calls.includes(result)
    )
      return null;
    ids.push(result);
  }
  if (new Set(ids).size !== ids.length || new Set(calls).size !== calls.length) return null;
  return { stepKind: 'tool_follow_up', api, assistantIndex, ids };
}

// Use only the final exchange. Missing tool anchors must not fall through to the turn ID.
export function manualStep(
  api: string,
  body: unknown,
  clientRequestId: string | null
): ManualStep | null {
  const first: ManualStep | null = clientRequestId?.trim()
    ? { stepKind: 'first_step', clientRequestId }
    : null;
  if (api === 'responses') {
    const input = field(body, 'input');
    if (typeof input === 'string') return first;
    const entries = items(input);
    let i = entries.length;
    while (i && field(entries[i - 1], 'type') === 'function_call_output') i--;
    if (i === entries.length) return field(entries.at(-1), 'role') === 'user' ? first : null;
    let start = i;
    while (start && field(entries[start - 1], 'type') === 'function_call') start--;
    return followUp(
      api,
      start,
      entries.slice(start, i).map(x => field(x, 'call_id')),
      entries.slice(i).map(x => field(x, 'call_id'))
    );
  }
  const messages = items(field(body, 'messages'));
  const last = messages.at(-1);
  if (api === 'chat_completions') {
    if (field(last, 'role') === 'user') return first;
    let i = messages.length;
    while (i && field(messages[i - 1], 'role') === 'tool') i--;
    const assistant = messages[i - 1];
    if (field(assistant, 'role') !== 'assistant') return null;
    return followUp(
      api,
      i - 1,
      items(field(assistant, 'tool_calls')).map(x => field(x, 'id')),
      messages.slice(i).map(x => field(x, 'tool_call_id'))
    );
  }
  if (api !== 'messages' || field(last, 'role') !== 'user') return null;
  const blocks = items(field(last, 'content'));
  const results = blocks.filter(x => field(x, 'type') === 'tool_result');
  if (
    !results.length ||
    blocks.some(x => {
      const text = field(x, 'text');
      return field(x, 'type') === 'text' && typeof text === 'string' && text.trim();
    })
  )
    return first;
  const assistant = messages.at(-2);
  if (field(assistant, 'role') !== 'assistant') return null;
  const calls = items(field(assistant, 'content')).filter(x => field(x, 'type') === 'tool_use');
  return followUp(
    api,
    messages.length - 2,
    calls.map(x => field(x, 'id')),
    results.map(x => field(x, 'tool_use_id'))
  );
}
