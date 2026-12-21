import { describe, expect, it } from 'vitest';
import { captureEndpointSuffix, captureRequestShape } from './capture-shape';

describe('probe capture request shape', () => {
  it('keeps chat families on the captured body with effort-placeholdered reasoning params', () => {
    const body = {
      model: 'capture/model',
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'task' },
      ],
      reasoning: { effort: 'high', summary: 'auto' },
      temperature: 0.2,
      tools: [{ type: 'function' }],
    };
    const shape = captureRequestShape({ endpoint: 'chat', effort: 'high', body });

    expect(shape.suffix).toBe('/chat/completions');
    expect(captureEndpointSuffix('chat')).toBe('/chat/completions');
    expect(shape.body).toBe(body);
    expect(shape.systemItem).toBe(body.messages[0]);
    expect(shape.systemRole).toBe('system');
    expect(shape.variantParams).toEqual({
      reasoning: { effort: '{{EFFORT}}', summary: 'auto' },
    });
    expect(shape.variantOwned).toEqual(['reasoning']);
    expect(shape.fixedParams).toEqual({});
    expect(shape.toolBlockParams).toEqual({});
  });

  it('preserves captured responses reasoning and system role without an effort', () => {
    const body = {
      model: 'capture/model',
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'system prompt' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'task' }] },
      ],
      reasoning: { effort: 'medium' },
      tools: [{ type: 'function' }],
    };
    const shape = captureRequestShape({ endpoint: 'responses', effort: null, body });

    expect(shape.suffix).toBe('/responses');
    expect(shape.body).toBe(body);
    expect(shape.systemItem).toBe(body.input[0]);
    expect(shape.systemRole).toBe('system');
    expect(shape.variantParams).toEqual({ reasoning: { effort: 'medium' } });
    expect(shape.variantOwned).toEqual(['reasoning']);
    expect(shape.fixedParams).toEqual({});
    expect(shape.toolBlockParams).toEqual({});
  });

  it('rewrites responses families with an effort into developer role and encrypted reasoning', () => {
    const body = {
      model: 'capture/model',
      input: [
        { role: 'system', content: [{ type: 'input_text', text: 'system prompt' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'task' }] },
      ],
      tools: [{ type: 'function' }],
    };
    const shape = captureRequestShape({ endpoint: 'responses', effort: 'high', body });

    expect(shape.suffix).toBe('/responses');
    expect(shape.systemRole).toBe('developer');
    expect(shape.body).toEqual({
      ...body,
      reasoning: { effort: 'high' },
      include: ['reasoning.encrypted_content'],
      input: [{ ...body.input[0], role: 'developer' }, body.input[1]],
    });
    expect(shape.variantParams).toEqual({
      reasoning: { effort: '{{EFFORT}}' },
      include: ['reasoning.encrypted_content'],
    });
    expect(shape.variantOwned).toEqual(['reasoning']);
    expect(shape.fixedParams).toEqual({});
  });

  it('derives anthropic thinking, output_config and tool block params from the variant', () => {
    const body = {
      model: 'capture/model',
      system: [{ type: 'text', text: 'system prompt' }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'task' }] },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tool_1',
              name: 'bash',
              input: { command: 'ls' },
              cache_control: { type: 'ephemeral' },
            },
          ],
        },
      ],
      tools: [{ name: 'bash' }],
      thinking: { type: 'enabled' },
      output_config: { effort: 'high' },
      max_tokens: 4096,
    };
    const shape = captureRequestShape({ endpoint: 'anthropic', effort: 'high', body });

    expect(shape.suffix).toBe('/messages');
    expect(captureEndpointSuffix('anthropic')).toBe('/messages');
    expect(shape.systemItem).toEqual({ role: 'system', content: body.system });
    expect(shape.systemRole).toBe('system');
    expect(shape.body).toEqual({
      ...body,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    });
    expect(shape.variantParams).toBeNull();
    expect(shape.variantOwned).toEqual(['thinking', 'output_config']);
    expect(shape.fixedParams).toEqual({ thinking: { type: 'disabled' } });
    expect(shape.toolBlockParams).toEqual({ cache_control: { type: 'ephemeral' } });
  });

  it('disables anthropic thinking for the none variant and preserves the body without an effort', () => {
    const body = {
      model: 'capture/model',
      system: 'system prompt',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'task' }] }],
      tools: [{ name: 'bash' }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'none' },
    };

    const { output_config: _outputConfig, ...bodyWithoutOutputConfig } = body;
    const noneShape = captureRequestShape({ endpoint: 'anthropic', effort: 'none', body });
    expect(noneShape.body).toEqual({
      ...bodyWithoutOutputConfig,
      thinking: { type: 'disabled' },
    });
    expect(noneShape.body).not.toHaveProperty('output_config');
    expect(noneShape.fixedParams).toEqual({ thinking: { type: 'disabled' } });

    const noEffortShape = captureRequestShape({ endpoint: 'anthropic', effort: null, body });
    expect(noEffortShape.body).toBe(body);
    expect(noEffortShape.variantParams).toBeNull();
    expect(noEffortShape.fixedParams).toEqual({ thinking: { type: 'disabled' } });
  });
});
