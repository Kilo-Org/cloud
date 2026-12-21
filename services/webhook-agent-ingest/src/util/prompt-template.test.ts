import { describe, it, expect, vi } from 'vitest';
import { renderPromptTemplate } from './prompt-template';

describe('renderPromptTemplate', () => {
  const baseRequest = {
    body: '{"event": "test"}',
    method: 'POST',
    path: '/webhook',
    headers: { 'content-type': 'application/json', 'x-custom': 'value' },
    queryString: 'foo=bar',
    sourceIp: '192.168.1.1',
    timestamp: '2024-01-15T12:00:00Z',
  };

  it('replaces {{body}} with raw body', () => {
    const template = 'Body: {{body}}';
    const result = renderPromptTemplate(template, baseRequest);
    expect(result).toBe('Body: {"event": "test"}');
  });

  it('replaces {{bodyJson}} with pretty-printed JSON', () => {
    const template = 'Body:\n{{bodyJson}}';
    const result = renderPromptTemplate(template, baseRequest);
    expect(result).toBe('Body:\n{\n  "event": "test"\n}');
  });

  it('returns raw body for {{bodyJson}} when body is not valid JSON', () => {
    const template = 'Body: {{bodyJson}}';
    const request = { ...baseRequest, body: 'plain text body' };
    const result = renderPromptTemplate(template, request);
    expect(result).toBe('Body: plain text body');
  });

  it('renders a manually invoked scheduled request from its capture timestamp and empty body', () => {
    const request = {
      body: '{}',
      method: 'SCHEDULED',
      path: '/',
      headers: {},
      queryString: null,
      sourceIp: null,
      timestamp: '2026-08-28T15:00:00.000Z',
    };

    expect(
      renderPromptTemplate(
        '{{scheduledTime}} / {{timestamp}} / {{body}} / {{bodyJson}} / {{headers}}',
        request
      )
    ).toBe('2026-08-28T15:00:00.000Z / 2026-08-28T15:00:00.000Z / {} / {} / {}');
  });

  it('does not substitute a scheduled time for an ordinary webhook', () => {
    expect(renderPromptTemplate('Scheduled: {{scheduledTime}}', baseRequest)).toBe('Scheduled: ');
  });

  it('does not expand placeholders contained in request data', () => {
    const request = {
      ...baseRequest,
      body: 'payload {{sourceIp}} {{headers}}',
      queryString: '{{body}}',
    };
    expect(renderPromptTemplate('{{body}} | {{query}} | {{unknown}}', request)).toBe(
      'payload {{sourceIp}} {{headers}} | {{body}} | {{unknown}}'
    );
  });

  it('lazily evaluates placeholders and memoizes repeated references', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      renderPromptTemplate('{{method}} {{body}}', baseRequest);
      expect(parseSpy).not.toHaveBeenCalled();

      renderPromptTemplate('{{bodyJson}} / {{bodyJson}}', baseRequest);
      expect(parseSpy).toHaveBeenCalledTimes(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('falls back to the raw body when JSON exceeds the depth budget', () => {
    const body = '['.repeat(200) + '1' + ']'.repeat(200);
    expect(renderPromptTemplate('{{bodyJson}}', { ...baseRequest, body })).toBe(body);
  });

  it('falls back to the raw body when pretty-printed JSON exceeds the size budget', () => {
    const depth = 20;
    const element = '['.repeat(depth) + '1' + ']'.repeat(depth);
    const body = `[${Array.from({ length: 2000 }, () => element).join(',')}]`;
    expect(body.length).toBeLessThanOrEqual(256 * 1024);
    expect(renderPromptTemplate('{{bodyJson}}', { ...baseRequest, body })).toBe(body);
  });

  it('replaces multiple placeholders in a template', () => {
    const template = `Process this {{method}} webhook to {{path}}:

Request body:
{{bodyJson}}

Headers:
{{headers}}

Query: {{query}}
From: {{sourceIp}}
At: {{timestamp}}`;

    const result = renderPromptTemplate(template, baseRequest);

    expect(result).toContain('Process this POST webhook to /webhook');
    expect(result).toContain('"event": "test"');
    expect(result).toContain('"content-type": "application/json"');
    expect(result).toContain('Query: foo=bar');
    expect(result).toContain('From: 192.168.1.1');
    expect(result).toContain('At: 2024-01-15T12:00:00Z');
  });
});
