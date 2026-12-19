import { describe, expect, it, vi } from 'vitest';
import {
  analyzeRoutingRequest,
  detectRequiredInputModalities,
  estimateRoutingTokens,
  normalizeClassifierInput,
  redactProviderHints,
} from './normalize';

describe('classifier input normalization', () => {
  it('captures the first and latest user prompt text for long chat completion sessions', () => {
    expect(
      normalizeClassifierInput('chat_completions', {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'system', content: 'You are Kilo Code.' },
          { role: 'user', content: '<task>Add tests for the parser.</task>' },
          { role: 'assistant', content: 'I will inspect the repo.' },
          { role: 'user', content: 'Actually focus on latency instead.' },
        ],
      })
    ).toMatchObject({
      userPromptPrefix: 'Add tests for the parser.',
      latestUserPromptPrefix: 'Actually focus on latency instead.',
    });
  });

  it('keeps prefixes stable and cheap on very long prompt text', () => {
    // Extraction walks message content with forward-only cursors, so the cost
    // tracks the length of the text. The budget leaves room for a loaded CI
    // runner while still failing far below the cost of an unbounded scan.
    const budgetMs = 1000;
    const cases: Array<{ content: string; prefix: string }> = [
      { content: `<task>${' '.repeat(500_000)}`, prefix: '<task>' },
      { content: `<task>open${' '.repeat(500_000)}`, prefix: '<task>open' },
      { content: '<thinking>'.repeat(50_000), prefix: '<thinking>'.repeat(100) },
    ];

    const started = performance.now();
    for (const { content, prefix } of cases) {
      expect(
        normalizeClassifierInput('chat_completions', {
          model: 'anthropic/claude-sonnet-4',
          messages: [{ role: 'user', content }],
        })
      ).toMatchObject({ userPromptPrefix: prefix });
    }
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('normalizes a content value nested far deeper than any client needs', () => {
    // Content is accepted as `z.unknown()`, so its nesting is whatever the
    // caller sent. Every walk over it stays inside its budget, so a deeply
    // nested value answers with the documented empty result.
    const budgetMs = 2000;
    const nested = (levels: number): unknown => {
      let value: unknown = 'nested prompt text';
      for (let level = 0; level < levels; level++) {
        value = { content: [value] };
      }
      return value;
    };

    const started = performance.now();

    expect(
      normalizeClassifierInput('chat_completions', {
        model: 'anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: nested(20_000) }],
      })
    ).toMatchObject({ userPromptPrefix: null });
    expect(
      normalizeClassifierInput('responses', {
        model: 'openai/gpt-5-mini',
        input: [{ role: 'user', content: nested(20_000) }],
      })
    ).toMatchObject({ userPromptPrefix: null });
    expect(
      normalizeClassifierInput('messages', {
        model: 'anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: nested(20_000) }],
      })
    ).toMatchObject({ userPromptPrefix: null });

    // The same body reaches the modality and token-estimate walks.
    const deep = { model: 'm', messages: [{ role: 'user', content: nested(20_000) }] };
    expect(detectRequiredInputModalities(deep)).toEqual([]);
    expect(estimateRoutingTokens(deep)).toBe(0);

    // Nesting a plausible shape well inside the budget is unaffected.
    expect(
      normalizeClassifierInput('chat_completions', {
        model: 'anthropic/claude-sonnet-4',
        messages: [{ role: 'user', content: nested(20) }],
      })
    ).toMatchObject({ userPromptPrefix: 'nested prompt text' });

    expect(performance.now() - started).toBeLessThan(budgetMs);
  });

  it('normalizes a generateContent body', () => {
    expect(
      normalizeClassifierInput('generate_content', {
        model: 'opencode-go/gemini-4-argon',
        stream: true,
        systemInstruction: { parts: [{ text: 'You are a coding agent.' }] },
        contents: [
          { role: 'user', parts: [{ text: 'Fix the bug.' }] },
          { role: 'model', parts: [{ functionCall: { name: 'read', args: {} } }] },
          { role: 'user', parts: [{ text: 'Now add a test.' }] },
        ],
        tools: [{ functionDeclarations: [{ name: 'read' }] }],
      })
    ).toMatchObject({
      apiKind: 'generate_content',
      requestedModel: 'opencode-go/gemini-4-argon',
      systemPromptPrefix: 'You are a coding agent.',
      userPromptPrefix: 'Fix the bug.',
      latestUserPromptPrefix: 'Now add a test.',
      messageCount: 3,
      hasTools: true,
      stream: true,
    });
    expect(normalizeClassifierInput('generate_content', { model: 'm' })).toBeNull();
  });

  it('reads Gemini media parts and text for capability routing', () => {
    const body = {
      model: 'm',
      systemInstruction: { parts: [{ text: 'abcd' }] },
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'abcdefgh' },
            { inlineData: { mimeType: 'image/png', data: 'A'.repeat(4000) } },
            { fileData: { mimeType: 'application/pdf', fileUri: 'gs://b/f.pdf' } },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 100 },
    };
    expect(detectRequiredInputModalities(body)).toEqual(['file', 'image']);
    expect(estimateRoutingTokens(body)).toBe(103);
  });

  it('keeps the user text ahead of a stripped block near the window size', () => {
    // The gathering window has to clear a whole agent block, because the strip
    // passes see a block's closer only when it falls inside the gathered text.
    // This block is close to a mebibyte with its closer inside the window, so a
    // window of a few tens of kilobytes fails here.
    const budgetMs = 2000;
    const userText = 'Refactor the billing retry path and add a regression test.';
    const content = `${userText}\n<environment_details>\n${'src/app/page.tsx\n'.repeat(58_000)}</environment_details>`;
    expect(content.length).toBeGreaterThan(900_000);

    const started = performance.now();
    const chat = normalizeClassifierInput('chat_completions', {
      model: 'anthropic/claude-sonnet-4',
      messages: [{ role: 'user', content }],
    });
    const responses = normalizeClassifierInput('responses', {
      model: 'openai/gpt-5-mini',
      input: [{ role: 'user', content }],
    });
    const messages = normalizeClassifierInput('messages', {
      model: 'anthropic/claude-sonnet-4',
      messages: [{ role: 'user', content }],
    });
    const elapsed = performance.now() - started;

    expect(chat?.userPromptPrefix).toBe(userText);
    expect(responses?.userPromptPrefix).toBe(userText);
    expect(messages?.userPromptPrefix).toBe(userText);
    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('keeps the leading prefix of a message larger than the gathering window', () => {
    const budgetMs = 2000;
    const huge =
      'Add a regression test for the timeout path. ' +
      'lorem ipsum dolor sit amet '.repeat(200_000);

    const started = performance.now();
    const result = normalizeClassifierInput('chat_completions', {
      model: 'anthropic/claude-sonnet-4',
      messages: [{ role: 'user', content: huge }],
    });
    const elapsed = performance.now() - started;

    expect(result?.userPromptPrefix).toBe(huge.slice(0, 1000));
    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('keeps a late image and the full text count in a long conversation', () => {
    // The body-wide walks are linear in the parsed body and bounded by depth,
    // so a multi-hundred-turn history still reports the modality and text of
    // its newest turns instead of stopping partway through the array.
    const history = Array.from({ length: 300 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: 'x'.repeat(1000),
    }));
    const body = {
      model: 'anthropic/claude-sonnet-4',
      messages: [
        ...history,
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this screenshot?' },
            { type: 'image_url', image_url: { url: 'https://example.com/diagram.png' } },
          ],
        },
      ],
    };

    expect(detectRequiredInputModalities(body)).toEqual(['image']);
    // 300 history messages x 1000 chars, plus the 28-char text part, over chars/4.
    expect(estimateRoutingTokens(body)).toBe(Math.floor((300_000 + 28) / 4));
  });

  it('strips redundant tool result content from prompt prefixes', () => {
    expect(
      normalizeClassifierInput('chat_completions', {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '<task>Fix the webhook retry bug.</task>' },
              {
                type: 'tool_result',
                content: 'unneeded file contents and command output',
              },
            ],
          },
          {
            role: 'assistant',
            content: '<read_file><path>src/webhook.ts</path></read_file>',
          },
          {
            role: 'user',
            content:
              'Actually simplify the retry parser. <read_file><path>src/retry.ts</path></read_file> [ERROR] stack trace',
          },
        ],
      })
    ).toMatchObject({
      userPromptPrefix: 'Fix the webhook retry bug.',
      latestUserPromptPrefix: 'Actually simplify the retry parser.',
    });
  });

  it('captures the first and latest user prompt text for responses input arrays', () => {
    expect(
      normalizeClassifierInput('responses', {
        model: 'openai/gpt-5-mini',
        input: [
          { role: 'user', content: 'Draft an implementation plan.' },
          { role: 'assistant', content: 'Here is a plan.' },
          { role: 'user', content: [{ type: 'input_text', text: 'Now implement it.' }] },
        ],
      })
    ).toMatchObject({
      userPromptPrefix: 'Draft an implementation plan.',
      latestUserPromptPrefix: 'Now implement it.',
    });
  });

  it('ignores trailing Anthropic tool results when selecting the latest user prompt', () => {
    expect(
      normalizeClassifierInput('messages', {
        model: 'anthropic/claude-sonnet-4',
        messages: [
          { role: 'user', content: 'Write a migration plan.' },
          { role: 'assistant', content: [{ type: 'text', text: 'I will inspect the repo.' }] },
          { role: 'user', content: 'Actually debug the failing worker test.' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file', input: {} }],
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tool-1',
                content: 'file contents that should not classify the task',
              },
            ],
          },
        ],
      })
    ).toMatchObject({
      userPromptPrefix: 'Write a migration plan.',
      latestUserPromptPrefix: 'Actually debug the failing worker test.',
    });
  });

  it('returns null when the body does not match the API shape', () => {
    expect(normalizeClassifierInput('chat_completions', { model: 'auto' })).toBeNull();
    expect(normalizeClassifierInput('chat_completions', 'not an object')).toBeNull();
    expect(normalizeClassifierInput('messages', { model: '', messages: [] })).toBeNull();
  });

  it('redacts sensitive keys in provider hints', () => {
    expect(
      redactProviderHints({
        provider: { order: ['openai'], api_key: 'sk-secret' },
        providerOptions: undefined,
      })
    ).toEqual({
      provider: { order: ['openai'], api_key: '[REDACTED]' },
      providerOptions: null,
    });
  });

  it.each([
    'key',
    'private_key',
    'privateKey',
    'access_key',
    'accessKeyId',
    'client_key',
    'clientKey',
    'signing_key',
    'signingKey',
    'encryption_key',
    'encryptionKey',
    'x-functions-key',
    'apiKey',
    'secret',
    'password',
    'authorization',
    'passwordhash',
    'secretvalue',
    'tokenvalue',
    'cookievalue',
    'authorizationheader',
    'keyid',
    'mysql_pwd',
    'db_pass',
    'dbpass',
    'redis_passphrase',
    'passkey',
    'pgpass',
    'mongopass',
    'oraclepass',
    'pwd',
    'passphrase',
  ])('redacts the credential-bearing provider hint key %s', key => {
    const hints = redactProviderHints({
      provider: { order: ['openai'], [key]: 'provider-secret' },
      providerOptions: { openrouter: { sort: 'price', [key]: 'option-secret' } },
    });

    expect(hints).toEqual({
      provider: { order: ['openai'], [key]: '[REDACTED]' },
      providerOptions: { openrouter: { sort: 'price', [key]: '[REDACTED]' } },
    });
  });

  it('redacts credential keys beside a long property name', () => {
    // Every property name is scanned within the same fixed window, so a very
    // long one still leaves its neighbours' redaction intact.
    const budgetMs = 2000;
    const repeated = 'a' + 'key'.repeat(200_000);
    const provider = { order: ['openai'], api_key: 'sk-secret', [repeated]: 'value' };

    const started = performance.now();
    const hints = redactProviderHints({ provider, providerOptions: undefined });
    const elapsed = performance.now() - started;

    const kept = Object.entries(hints.provider as Record<string, unknown>);
    const longName = kept.find(([key]) => key.length > 256);

    expect(hints.provider).toMatchObject({ order: ['openai'], api_key: '[REDACTED]' });
    expect(kept).toHaveLength(3);
    expect(longName?.[0]).toMatch(/^akeykey[^\s]*\[truncated:[0-9a-f]{8}\]$/);
    expect(longName?.[1]).toBe('value');
    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('cuts an oversized property name and keeps its value', () => {
    const long = 'k'.repeat(2_000_000);
    const hints = redactProviderHints({
      provider: { order: ['openai'], [long]: 'kept' },
      providerOptions: undefined,
    });

    const kept = Object.entries(hints.provider as Record<string, unknown>);
    const longName = kept.find(([key]) => key.length > 256);

    expect(kept).toHaveLength(2);
    expect(longName?.[0]).toMatch(/^k{256}\[truncated:[0-9a-f]{8}\]$/);
    expect(longName?.[1]).toBe('kept');
    expect(JSON.stringify(hints).length).toBeLessThan(1000);
  });

  it('keeps two long property names apart when they share their first characters', () => {
    const shared = 'field'.repeat(100);
    const hints = redactProviderHints({
      provider: { [`${shared}-alpha`]: 'first', [`${shared}-beta`]: 'second' },
      providerOptions: undefined,
    });

    const kept = Object.entries(hints.provider as Record<string, unknown>);

    expect(kept).toHaveLength(2);
    expect(kept.map(([, value]) => value).sort()).toEqual(['first', 'second']);
    for (const [key] of kept) {
      expect(key.startsWith(shared.slice(0, 256))).toBe(true);
      expect(key).toMatch(/\[truncated:[0-9a-f]{8}\]$/);
    }
  });

  it('redacts credential-bearing keys nested in provider option arrays', () => {
    expect(
      redactProviderHints({
        provider: undefined,
        providerOptions: { chain: [{ sort: 'price', privateKey: 'nested-secret' }] },
      })
    ).toEqual({
      provider: null,
      providerOptions: { chain: [{ sort: 'price', privateKey: '[REDACTED]' }] },
    });
  });

  it('keeps provider routing hints that name no credential', () => {
    const provider = {
      order: ['openai'],
      only: ['openai'],
      ignore: ['azure'],
      sort: 'latency',
      data_collection: 'deny',
      zdr: true,
      allow_fallbacks: false,
      quantizations: ['int8'],
      monkey: 'banana',
      compass: 'north',
      trespasses: 'none',
      overpass: 'closed',
      passage: 'open',
      passthrough: 'none',
    };

    expect(redactProviderHints({ provider, providerOptions: undefined })).toEqual({
      provider,
      providerOptions: null,
    });
  });

  it('stops walking pathologically large arrays once the budget is exhausted', () => {
    const huge = Array.from({ length: 10_000 }, (_, index) => `entry-${index}`);

    const hints = redactProviderHints({ provider: huge, providerOptions: undefined });
    const provider = hints.provider as unknown[];

    expect(provider.length).toBeLessThan(600);
    expect(provider.slice(0, 3)).toEqual(['entry-0', 'entry-1', 'entry-2']);
    expect(provider.at(-1)).toBe('[TRUNCATED]');
  });

  it('stops walking pathologically key-dense objects once the budget is exhausted', () => {
    const huge = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`field-${index}`, index])
    );

    const hints = redactProviderHints({ provider: huge, providerOptions: undefined });
    const provider = hints.provider as Record<string, unknown>;

    expect(Object.keys(provider).length).toBeLessThan(600);
    expect(provider['field-0']).toBe(0);
    expect(provider['[truncated]']).toBe('[TRUNCATED]');
  });

  it('cuts one oversized string in the provider hints and marks it', () => {
    const long = 'p'.repeat(2_000_000);
    const hints = redactProviderHints({
      provider: { order: ['openai'], passthrough: long },
      providerOptions: undefined,
    });

    expect(hints.provider).toEqual({
      order: ['openai'],
      passthrough: `${'p'.repeat(256)}[TRUNCATED]`,
    });
    expect(JSON.stringify(hints).length).toBeLessThan(1000);
  });

  it('cuts oversized strings nested in provider options', () => {
    const long = 'o'.repeat(2_000_000);
    const hints = redactProviderHints({
      provider: undefined,
      providerOptions: { openrouter: { sort: 'price', transforms: [long] } },
    });

    expect(hints.providerOptions).toEqual({
      openrouter: { sort: 'price', transforms: [`${'o'.repeat(256)}[TRUNCATED]`] },
    });
    expect(JSON.stringify(hints).length).toBeLessThan(1000);
  });

  it('copies a hint string at the cap unchanged and cuts the next character', () => {
    const atCap = 'a'.repeat(256);
    const overCap = 'a'.repeat(257);

    expect(
      redactProviderHints({ provider: { first: atCap, second: overCap }, providerOptions: null })
    ).toEqual({
      provider: { first: atCap, second: `${'a'.repeat(256)}[TRUNCATED]` },
      providerOptions: null,
    });
  });

  it('keeps the mirrored snapshot bounded when every hint string is oversized', () => {
    const oversized = 'x'.repeat(100_000);
    const provider = Object.fromEntries(
      Array.from({ length: 600 }, (_, index) => [`field-${index}`, oversized])
    );

    const hints = redactProviderHints({ provider, providerOptions: provider });

    // Every visited string is cut to the per-string cap, so the snapshot size
    // follows the node budget.
    expect(JSON.stringify(hints).length).toBeLessThan(200_000);
  });

  it('uses caller-captured requestedModel and providerHints over the body values', () => {
    expect(
      normalizeClassifierInput(
        'chat_completions',
        {
          model: 'anthropic/claude-sonnet-4',
          provider: { order: ['google'] },
          messages: [{ role: 'user', content: 'Fix the bug.' }],
        },
        {
          requestedModel: 'kilo-auto/free',
          providerHints: { provider: { order: ['anthropic'] }, providerOptions: null },
        }
      )
    ).toMatchObject({
      requestedModel: 'kilo-auto/free',
      providerHints: { provider: { order: ['anthropic'] }, providerOptions: null },
    });
  });
});

describe('detectRequiredInputModalities', () => {
  it('returns [] for text-only bodies', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'Hello' },
        ],
      })
    ).toEqual([]);
  });

  it('returns [] for malformed or non-object input without throwing', () => {
    expect(detectRequiredInputModalities(null)).toEqual([]);
    expect(detectRequiredInputModalities(undefined)).toEqual([]);
    expect(detectRequiredInputModalities('garbage')).toEqual([]);
    expect(detectRequiredInputModalities(42)).toEqual([]);
    expect(detectRequiredInputModalities({})).toEqual([]);
  });

  it('detects image_url in OpenAI chat completions', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'What is this?' },
              { type: 'image_url', image_url: { url: 'https://example.com/cat.png' } },
            ],
          },
        ],
      })
    ).toEqual(['image']);
  });

  it('detects image and document parts in Anthropic messages', () => {
    expect(
      detectRequiredInputModalities({
        model: 'claude-sonnet-4-20250514',
        system: 'You analyze images.',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', data: 'aGVsbG8=' } },
              { type: 'text', text: 'Describe it.' },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'document', source: { type: 'base64', data: 'ZG9j' } }],
          },
        ],
      })
    ).toEqual(['file', 'image']);
  });

  it('detects input_image and input_file in OpenAI Responses API', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        input: [
          { role: 'user', content: 'Look at this' },
          {
            role: 'user',
            content: [
              { type: 'input_image', image_url: 'https://example.com/x.png' },
              { type: 'input_file', file_data: 'data:application/pdf;base64,AAA' },
            ],
          },
        ],
      })
    ).toEqual(['file', 'image']);
  });

  it('deduplicates repeated modalities across messages', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'a' } }] },
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'b' } }] },
        ],
      })
    ).toEqual(['image']);
  });

  it('does not treat a bare `file` key in tool output as a file request', () => {
    // A `read_file`-style tool result whose `content` is a structured object
    // with a `file` property must not be misdetected as a document request.
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [
          { role: 'user', content: 'Read src/webhook.ts' },
          {
            role: 'tool',
            content: [{ type: 'tool_result', content: { file: 'src/webhook.ts', lines: 42 } }],
          },
        ],
      })
    ).toEqual([]);
  });

  it('does not walk Anthropic tool_use arguments', () => {
    // `input` is a message list only on the body; here it holds tool arguments.
    expect(
      detectRequiredInputModalities({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Fetch the page' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_1',
                name: 'fetch',
                input: { image_url: 'https://example.com/x.png' },
              },
            ],
          },
        ],
      })
    ).toEqual([]);
  });

  it('does not walk an object tool_result content payload', () => {
    expect(
      detectRequiredInputModalities({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Fetch the page' },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: { image_url: 'https://example.com/x.png' },
              },
            ],
          },
        ],
      })
    ).toEqual([]);
  });

  it('does not treat an input_image key in tool output as a media part', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [
          { role: 'user', content: 'Look at this' },
          {
            role: 'tool',
            content: [{ type: 'tool_result', content: { input_image: 'aGVsbG8=' } }],
          },
        ],
      })
    ).toEqual([]);
  });

  it('does not walk an OpenAI Responses function_call_output payload', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: { image_url: 'https://example.com/x.png' },
          },
        ],
      })
    ).toEqual([]);
  });

  it('detects a typed image block inside an OpenAI Responses tool output list', () => {
    // A function tool can return images the model receives, so an output list
    // is walked as parts.
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        input: [
          { role: 'user', content: 'Screenshot the page' },
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: [{ type: 'input_image', image_url: 'https://example.com/x.png' }],
          },
        ],
      })
    ).toEqual(['image']);
  });

  it('does not read a media key out of a tool output string', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        input: [
          {
            type: 'function_call_output',
            call_id: 'call_1',
            output: '{"image_url":"https://example.com/x.png"}',
          },
        ],
      })
    ).toEqual([]);
  });

  it('detects a typed image block inside an Anthropic tool_result content array', () => {
    // A tool result can return images the model receives, so array content is
    // walked as parts.
    expect(
      detectRequiredInputModalities({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Look at this' },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_1',
                content: [{ type: 'image', source: { type: 'base64', data: 'AA' } }],
              },
            ],
          },
        ],
      })
    ).toEqual(['image']);
  });

  it('detects a bare image_url key on a content part with no type discriminator', () => {
    expect(
      detectRequiredInputModalities({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: [{ image_url: 'https://example.com/cat.png' }] }],
      })
    ).toEqual(['image']);
  });

  it('returns [] for a text-only body with a normal tool_use argument object', () => {
    expect(
      detectRequiredInputModalities({
        model: 'claude-sonnet-4-20250514',
        messages: [
          { role: 'user', content: 'Call the API' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'toolu_2',
                name: 'fetch',
                input: { url: 'x', method: 'GET' },
              },
            ],
          },
        ],
      })
    ).toEqual([]);
  });

  it('does not claim support for Gemini native contents[].parts[] bodies', () => {
    // Native Gemini request bodies never reach this helper: the gateway only
    // invokes auto-routing for chat_completions / responses / messages shapes,
    // and normalizeClassifierInput rejects any other top-level structure. The
    // doc comment therefore does not advertise Gemini-style support.
    expect(
      detectRequiredInputModalities({
        contents: [
          {
            parts: [
              { inline_data: { mime_type: 'image/png', data: 'iVBORw0KGgo=' } },
              { text: 'What is this?' },
            ],
          },
        ],
      })
    ).toEqual([]);
  });
});

describe('estimateRoutingTokens', () => {
  it('returns 0 for non-object input', () => {
    expect(estimateRoutingTokens(null)).toBe(0);
    expect(estimateRoutingTokens(undefined)).toBe(0);
    expect(estimateRoutingTokens('not an object')).toBe(0);
  });

  it('estimates text-only chat completion bodies via chars/4', () => {
    // "Hello world, this is a test." = 28 chars => 28/4 = 7
    expect(
      estimateRoutingTokens({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'Hello world, this is a test.' }],
      })
    ).toBe(7);
  });

  it('excludes remote image URL strings from the estimate', () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(2000) + '.png';
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image.' },
            { type: 'image_url', image_url: { url: longUrl } },
          ],
        },
      ],
    });
    // Only "Describe this image." (20 chars) / 4 = 5
    expect(estimate).toBe(5);
  });

  it('excludes large base64 image payloads from the estimate', () => {
    const base64 = 'B'.repeat(50_000);
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What?' },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${base64}` } },
          ],
        },
      ],
    });
    expect(estimate).toBe(1); // "What?" is 5 chars => 5/4 = 1.25 => round = 1
  });

  it('counts tool_calls function arguments as text', () => {
    const args = JSON.stringify({
      path: '/tmp/foo.ts',
      content: 'x'.repeat(2000),
    });
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: 'Edit file' },
        {
          role: 'assistant',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'write_file', arguments: args },
            },
          ],
        },
      ],
    });
    // "Edit file" (9) + args length (2000+ chars) / 4
    const expected = Math.round((9 + args.length) / 4);
    expect(estimate).toBe(expected);
  });

  it('counts Anthropic tool_use input serialized as text', () => {
    const toolUse = {
      type: 'tool_use',
      id: 'tool-1',
      name: 'read_file',
      input: { path: '/tmp/foo.ts', offset: 'x'.repeat(2000) },
    };
    const estimate = estimateRoutingTokens({
      model: 'claude-sonnet-4-20250514',
      messages: [
        { role: 'user', content: 'Read the file' },
        { role: 'assistant', content: [toolUse] },
      ],
    });
    // "Read the file" (13) + JSON.stringify(toolUse.input) length / 4
    const inputJsonLen = JSON.stringify(toolUse.input).length;
    const expected = Math.round((13 + inputJsonLen) / 4);
    expect(estimate).toBe(expected);
  });

  it('counts Responses API function_call arguments as text', () => {
    const args = 'x'.repeat(4000);
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      input: [{ type: 'function_call', name: 'do_thing', arguments: args }],
    });
    expect(estimate).toBe(Math.round(args.length / 4));
  });

  it('adds max_tokens to the estimate', () => {
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 500,
    });
    // "hi" = 2 chars => 0.5, + 500 => 500.5 => round = 501
    expect(estimate).toBe(501);
  });

  it('adds max_completion_tokens to the estimate', () => {
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 1000,
    });
    expect(estimate).toBe(1001);
  });

  it('adds max_output_tokens to the estimate', () => {
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      max_output_tokens: 256,
    });
    expect(estimate).toBe(257);
  });

  it('returns 0 for a completely empty body with no reservation', () => {
    expect(estimateRoutingTokens({})).toBe(0);
  });

  it('counts Responses API function_call_output output field, not content', () => {
    const output = 'x'.repeat(1000);
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      input: [{ type: 'function_call_output', call_id: 'call-1', output }],
    });
    expect(estimate).toBe(Math.round(output.length / 4));
  });

  it('does not zero-count a large Responses function_call_output output', () => {
    const output = 'x'.repeat(100_000);
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      input: [{ type: 'function_call_output', call_id: 'call-1', output }],
    });
    expect(estimate).toBe(Math.round(output.length / 4));
  });

  it('counts Anthropic tool_result content as before', () => {
    const content = 'x'.repeat(1000);
    const estimate = estimateRoutingTokens({
      model: 'claude-sonnet-4-20250514',
      messages: [
        { role: 'user', content: 'Read file' },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content }] },
      ],
    });
    expect(estimate).toBe(Math.round((9 + content.length) / 4));
  });

  it('returns a positive integer (never fractional, never 0 when text exists)', () => {
    // 1 char / 4 = 0.25 => would round to 0, must floor to 1
    const estimate = estimateRoutingTokens({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'a' }],
    });
    expect(Number.isInteger(estimate)).toBe(true);
    expect(estimate).toBeGreaterThanOrEqual(1);
  });

  // Request bodies arrive as parsed JSON, so an array in any of these positions
  // must contribute no text. Every assertion also held before the guard
  // excluded arrays; they keep that result and fail if a walker starts reading
  // array indices as record fields.
  it('contributes no text from an array in a body, message or content position', () => {
    expect(estimateRoutingTokens([])).toBe(0);
    expect(estimateRoutingTokens(['x'.repeat(400)])).toBe(0);
    expect(estimateRoutingTokens({ messages: [['x'.repeat(400)]] })).toBe(0);
  });
});

describe('analyzeRoutingRequest', () => {
  const chatBody = {
    model: 'anthropic/claude-sonnet-4',
    messages: [
      { role: 'system', content: 'You are Kilo Code.' },
      { role: 'user', content: 'Fix the retry bug.' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tool-1',
            name: 'read_file',
            input: { path: 'src/retry.ts', note: 'quote " backslash \\ newline \n' },
          },
        ],
      },
      { role: 'user', content: 'Also inspect the screenshot.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'More detail.' },
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
        ],
      },
    ],
    tools: [{ type: 'function', function: { name: 'read_file' } }],
    max_tokens: 128,
  };

  const responsesBody = {
    model: 'openai/gpt-5-mini',
    instructions: 'Answer briefly.',
    input: [
      { role: 'user', content: 'Draft a plan.' },
      { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(200) },
      { role: 'assistant', content: [{ type: 'input_text', text: 'Working on it.' }] },
      {
        role: 'user',
        content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,AA' }],
      },
    ],
  };

  const messagesBody = {
    model: 'anthropic/claude-sonnet-4',
    system: [{ type: 'text', text: 'System prompt.' }],
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
      {
        role: 'user',
        content: [{ type: 'document', source: { type: 'base64', data: 'AA' } }],
      },
    ],
  };

  const generateBody = {
    model: 'opencode-go/gemini-4-argon',
    stream: true,
    systemInstruction: { parts: [{ text: 'You are a coding agent.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Fix the bug.' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'read',
              args: { path: 'src/a.ts', text: 'quoted "value"', list: [1, true, null] },
            },
          },
        ],
      },
      { parts: [{ functionResponse: { name: 'read', response: { content: 'file text' } } }] },
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
          { text: 'Now add a test.' },
        ],
      },
    ],
  };

  it('matches the separate normalization, modality, and token helpers for every API kind', () => {
    const cases = [
      ['chat_completions', chatBody],
      ['responses', responsesBody],
      ['messages', messagesBody],
      ['generate_content', generateBody],
    ] as const;

    for (const [apiKind, body] of cases) {
      const analysis = analyzeRoutingRequest(apiKind, body);
      expect(analysis, apiKind).not.toBeNull();
      expect(analysis!.input).toEqual(normalizeClassifierInput(apiKind, body));
      expect(analysis!.requiredInputModalities).toEqual(detectRequiredInputModalities(body));
      expect(analysis!.promptTokensEstimate).toBe(estimateRoutingTokens(body));
    }
  });

  it('matches the separate helpers with caller overrides', () => {
    const overrides = {
      requestedModel: 'kilo-auto/free',
      providerHints: { provider: { order: ['anthropic'] }, providerOptions: null },
    };
    const analysis = analyzeRoutingRequest('chat_completions', chatBody, overrides);
    expect(analysis).not.toBeNull();
    expect(analysis!.input).toEqual(
      normalizeClassifierInput('chat_completions', chatBody, overrides)
    );
    expect(analysis!.requiredInputModalities).toEqual(detectRequiredInputModalities(chatBody));
    expect(analysis!.promptTokensEstimate).toBe(estimateRoutingTokens(chatBody));
  });

  it('rejects the same invalid inputs as normalizeClassifierInput', () => {
    const invalidCases: [Parameters<typeof analyzeRoutingRequest>[0], unknown][] = [
      ['chat_completions', { model: 'auto' }],
      ['chat_completions', 'not an object'],
      ['chat_completions', { model: 'm', messages: [{ role: 1 }] }],
      ['chat_completions', { model: 'm', stream: 'yes', messages: [] }],
      ['chat_completions', { model: 'm', tools: {}, messages: [] }],
      ['responses', { model: '   ' }],
      ['messages', { model: 'm', messages: 'nope' }],
      ['generate_content', { model: 'm' }],
      ['generate_content', { model: 'm', contents: [{ role: null }] }],
      ['generate_content', { model: 'm', contents: [], systemInstruction: [] }],
    ];
    for (const [apiKind, body] of invalidCases) {
      expect(normalizeClassifierInput(apiKind, body), JSON.stringify(body)).toBeNull();
      expect(analyzeRoutingRequest(apiKind, body), JSON.stringify(body)).toBeNull();
    }
    expect(
      analyzeRoutingRequest('chat_completions', { model: '  m  ', messages: [] })?.input
        .requestedModel
    ).toBe('m');
  });

  it('estimates tool payload token lengths without calling JSON.stringify', () => {
    const anthropicInput = {
      path: 'src/file.ts',
      content: 'line\n"quoted"\\slash',
      nested: { list: [1, 2.5, true, false, null, 'x'] },
    };
    const geminiArgs = { path: 'src/a.ts', content: 'x'.repeat(500) };
    const geminiResponse = { stdout: 'ok', code: 0 };
    const expectedAnthropicLength = JSON.stringify(anthropicInput).length;
    const expectedGeminiArgsLength = JSON.stringify(geminiArgs).length;
    const expectedGeminiResponseLength = JSON.stringify(geminiResponse).length;

    const body = {
      model: 'claude',
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'write', input: anthropicInput }],
        },
      ],
    };
    const gemini = {
      model: 'gemini',
      contents: [
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'read', args: geminiArgs } },
            { functionResponse: { name: 'read', response: geminiResponse } },
          ],
        },
      ],
    };

    const spy = vi.spyOn(JSON, 'stringify');
    try {
      const anthropicTokens = estimateRoutingTokens(body);
      const geminiTokens = estimateRoutingTokens(gemini);
      const analysis = analyzeRoutingRequest('chat_completions', body);
      const geminiAnalysis = analyzeRoutingRequest('generate_content', gemini);
      expect(spy).not.toHaveBeenCalled();

      expect(anthropicTokens).toBe(Math.round(expectedAnthropicLength / 4));
      expect(geminiTokens).toBe(
        Math.round((expectedGeminiArgsLength + expectedGeminiResponseLength) / 4)
      );
      expect(analysis?.promptTokensEstimate).toBe(anthropicTokens);
      expect(geminiAnalysis?.promptTokensEstimate).toBe(geminiTokens);
    } finally {
      spy.mockRestore();
    }
  });

  it('reads each message content once instead of once per helper', () => {
    const makeBody = (counter: { contentReads: number }) => ({
      model: 'anthropic/claude-sonnet-4',
      messages: Array.from(
        { length: 20 },
        () =>
          new Proxy(
            { role: 'assistant', content: 'x'.repeat(20) },
            {
              get(target, property, receiver) {
                if (property === 'content') counter.contentReads += 1;
                return Reflect.get(target, property, receiver);
              },
            }
          )
      ),
    });

    const analysisCounter = { contentReads: 0 };
    expect(analyzeRoutingRequest('chat_completions', makeBody(analysisCounter))).not.toBeNull();

    const separateCounter = { contentReads: 0 };
    const separateBody = makeBody(separateCounter);
    normalizeClassifierInput('chat_completions', separateBody);
    detectRequiredInputModalities(separateBody);
    estimateRoutingTokens(separateBody);

    expect(analysisCounter.contentReads).toBe(20);
    expect(separateCounter.contentReads).toBeGreaterThanOrEqual(analysisCounter.contentReads * 2);
  });

  it('does not throw on deeply nested or non-JSON tool payloads and ignores inherited media keys', () => {
    let deep: unknown = { text: 'leaf' };
    for (let level = 0; level < 5000; level++) deep = { nested: deep };
    const body = {
      model: 'claude',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', input: deep }] },
        {
          role: 'user',
          content: [
            Object.create({ type: 'image', image_url: 'https://example.com/inherited.png' }),
          ],
        },
      ],
    };
    expect(() => estimateRoutingTokens(body)).not.toThrow();
    const analysis = analyzeRoutingRequest('chat_completions', body);
    expect(analysis?.requiredInputModalities).toEqual([]);
    expect(analysis?.promptTokensEstimate).toBe(estimateRoutingTokens(body));
    expect(detectRequiredInputModalities(body)).toEqual([]);
  });
});
