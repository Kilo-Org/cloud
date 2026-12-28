import { describe, expect, test } from 'vitest';
import { isReservedAgentSlug, RESERVED_AGENT_SLUGS } from '@kilocode/app-shared/agent-profile';
import {
  MAX_AGENT_OPTIONS_NESTING_DEPTH,
  MAX_PERMISSION_TOOL_ENTRIES,
} from '@kilocode/db/schema-types';
import { agentCreateInputSchema, agentUpdateInputSchema, BUILTIN_AGENT_SLUGS } from './agents';

describe('agentCreateInputSchema slug', () => {
  test.each([...RESERVED_AGENT_SLUGS])('refuses an id that belongs to the CLI: %j', slug => {
    expect(agentCreateInputSchema.safeParse({ slug, name: 'X', config: {} }).success).toBe(false);
  });

  test('accepts a free slug and keeps the input values', () => {
    const parsed = agentCreateInputSchema.parse({
      slug: 'reviewer',
      name: 'Reviewer',
      config: { prompt: 'You review' },
    });

    expect(parsed).toEqual({
      slug: 'reviewer',
      name: 'Reviewer',
      config: { prompt: 'You review' },
    });
  });
});

describe('agentCreateInputSchema config bounds', () => {
  test('accepts bounded permission maps and options', () => {
    const parsed = agentCreateInputSchema.safeParse({
      slug: 'reviewer',
      name: 'Reviewer',
      config: {
        permission: { edit: 'deny', bash: { 'git *': 'allow', '*': 'ask' } },
        options: { custom: { nested: ['value', 1, true, null] } },
      },
    });
    expect(parsed.success).toBe(true);
  });

  test('rejects oversized permission tool maps and deeply nested options', () => {
    const tools = Object.fromEntries(
      Array.from({ length: MAX_PERMISSION_TOOL_ENTRIES + 1 }, (_, index) => [
        `tool_${index}`,
        'allow',
      ])
    );
    expect(
      agentCreateInputSchema.safeParse({
        slug: 'reviewer',
        name: 'Reviewer',
        config: { permission: tools },
      }).success
    ).toBe(false);

    let deep: unknown = 'leaf';
    for (let index = 0; index < MAX_AGENT_OPTIONS_NESTING_DEPTH + 2; index += 1) {
      deep = { nested: deep };
    }
    expect(
      agentCreateInputSchema.safeParse({
        slug: 'reviewer',
        name: 'Reviewer',
        config: { options: { deep } },
      }).success
    ).toBe(false);
  });
});

describe('agentUpdateInputSchema slug', () => {
  test.each([...RESERVED_AGENT_SLUGS])('refuses an id that belongs to the CLI: %j', slug => {
    expect(agentUpdateInputSchema.safeParse({ slug }).success).toBe(false);
  });

  test('accepts a free slug and keeps it', () => {
    expect(agentUpdateInputSchema.parse({ slug: 'reviewer' })).toEqual({ slug: 'reviewer' });
  });
});

describe('BUILTIN_AGENT_SLUGS', () => {
  test('holds exactly the CLI-owned ids', () => {
    expect([...BUILTIN_AGENT_SLUGS].sort()).toEqual([...RESERVED_AGENT_SLUGS].sort());
  });

  // The CLI agent ids and the cloud mode aliases that share them. Adding an id
  // to the shared list is fine; removing one tightens nothing, so the set is
  // pinned here.
  test.each([
    'code',
    'plan',
    'debug',
    'orchestrator',
    'ask',
    'build',
    'architect',
    'custom',
    'general',
    'explore',
    'compaction',
    'title',
    'summary',
  ])('keeps %j owned by the CLI', slug => {
    expect(isReservedAgentSlug(slug)).toBe(true);
    expect(BUILTIN_AGENT_SLUGS.has(slug)).toBe(true);
  });

  test('leaves a profile id that belongs to no CLI agent alone', () => {
    expect(isReservedAgentSlug('reviewer')).toBe(false);
    expect(BUILTIN_AGENT_SLUGS.has('reviewer')).toBe(false);
  });
});
