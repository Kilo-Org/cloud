import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { errorLogFields } from './error-log-fields.js';

describe('errorLogFields', () => {
  it('keeps only the paths and codes of schema issues, never received values', () => {
    const schema = z.object({
      cloudAgentMcp: z.object({ url: z.literal('https://a.example.com') }),
    });
    const parsed = schema.safeParse({
      cloudAgentMcp: { url: 'https://secret.example.com/token-1' },
    });
    if (parsed.success) throw new Error('fixture parsed');

    const fields = errorLogFields(parsed.error);

    expect(fields).toEqual({
      errorName: 'ZodError',
      issues: [{ path: 'cloudAgentMcp.url', code: 'invalid_value' }],
    });
    expect(JSON.stringify(fields)).not.toContain('secret.example.com');
  });

  it('keeps only the name of other errors', () => {
    expect(errorLogFields(new TypeError('https://secret.example.com/token-1'))).toEqual({
      errorName: 'TypeError',
    });
    expect(errorLogFields('token-1')).toEqual({ errorName: 'unknown' });
  });
});
