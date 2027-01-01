import { describe, expect, test, vi } from 'vitest';
import { RUNTIME_LIMITS, RuntimeAgentContractSchema } from './runtime-contract';

const referenceJsonBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

function agentWithConfig(config: Record<string, unknown>) {
  return { slug: 'test-agent', name: 'Test Agent', config };
}

function patternRuleWithBytes(targetBytes: number): Record<string, 'allow'> {
  const entries = Math.ceil((targetBytes - 1) / 267);
  let remaining = targetBytes - 1 - 11 * entries - entries;
  const lengths = new Array<number>(entries).fill(1);
  for (let index = 0; index < entries; index += 1) {
    const extra = Math.min(255, remaining);
    lengths[index] += extra;
    remaining -= extra;
  }
  if (remaining !== 0) throw new Error(`Unable to build rule of ${targetBytes} bytes`);
  const rule: Record<string, 'allow'> = {};
  for (let index = 0; index < entries; index += 1) {
    const prefix = `k${index}_`;
    rule[`${prefix}${'a'.repeat(lengths[index] - prefix.length)}`] = 'allow';
  }
  return rule;
}

function replacePatternKeySuffix(
  rule: Record<string, 'allow'>,
  asciiLength: number,
  replacement: string
): Record<string, 'allow'> {
  const [key] = Object.keys(rule);
  const next: Record<string, 'allow'> = {};
  for (const [candidate, action] of Object.entries(rule)) {
    if (candidate === key) {
      next[`${key.slice(0, key.length - asciiLength)}${replacement}`] = action;
    } else {
      next[candidate] = action;
    }
  }
  return next;
}

const specialKeyCases = [
  { name: 'quote', asciiLength: 2, replacement: '"' },
  { name: 'backslash', asciiLength: 2, replacement: '\\' },
  { name: 'newline escape', asciiLength: 2, replacement: '\n' },
  { name: 'control escape', asciiLength: 6, replacement: '\u0001' },
  { name: 'two-byte UTF-8', asciiLength: 2, replacement: 'é' },
  { name: 'three-byte UTF-8', asciiLength: 3, replacement: '€' },
  { name: 'surrogate pair', asciiLength: 4, replacement: '😀' },
  { name: 'lone surrogate', asciiLength: 6, replacement: '\ud800' },
] as const;

function expectAgentIssue(
  result: ReturnType<typeof RuntimeAgentContractSchema.safeParse>,
  message: string
) {
  expect(result.success).toBe(false);
  expect(result.error?.issues.map(issue => issue.message)).toContain(message);
}

describe('RuntimeAgentContractSchema byte accounting', () => {
  test('matches JSON.stringify UTF-8 bytes for agent option strings at the limit', () => {
    const limit = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES;
    const message = `Agent options must serialize to at most ${limit} bytes`;
    for (const { replacement } of specialKeyCases) {
      const base = referenceJsonBytes({ value: replacement });
      const padding = limit - base;
      const exact = { value: `${replacement}${'a'.repeat(padding)}` };
      expect(referenceJsonBytes(exact)).toBe(limit);
      expect(
        RuntimeAgentContractSchema.safeParse(agentWithConfig({ options: exact })).success
      ).toBe(true);

      const over = { value: `${replacement}${'a'.repeat(padding + 1)}` };
      expectAgentIssue(
        RuntimeAgentContractSchema.safeParse(agentWithConfig({ options: over })),
        message
      );
    }
  });

  test('counts permission rule keys by JSON-escaped UTF-8 bytes at the rule limit', () => {
    const limit = RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES;
    const message = `Permission rules must serialize to at most ${limit} bytes`;
    for (const { replacement, asciiLength } of specialKeyCases) {
      const exactRule = replacePatternKeySuffix(
        patternRuleWithBytes(limit),
        asciiLength,
        replacement
      );
      expect(referenceJsonBytes(exactRule)).toBe(limit);
      expect(
        RuntimeAgentContractSchema.safeParse(agentWithConfig({ permission: { bash: exactRule } }))
          .success
      ).toBe(true);

      const overRule = replacePatternKeySuffix(
        patternRuleWithBytes(limit + 1),
        asciiLength,
        replacement
      );
      expect(referenceJsonBytes(overRule)).toBe(limit + 1);
      const result = RuntimeAgentContractSchema.safeParse(
        agentWithConfig({ permission: { bash: overRule } })
      );
      expectAgentIssue(result, message);
      expect(result.error?.issues[0]?.path).toEqual(['config', 'permission', 'bash']);
    }
  });

  test('counts permission config keys and rules once at the config limit', () => {
    const ruleLimit = RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES;
    const configLimit = RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES;
    const message = `Permission config must serialize to at most ${configLimit} bytes`;

    const buildConfig = (lastRuleBytes: number) => ({
      a: patternRuleWithBytes(ruleLimit),
      b: patternRuleWithBytes(ruleLimit),
      c: patternRuleWithBytes(ruleLimit),
      d: patternRuleWithBytes(lastRuleBytes),
    });
    const exactRuleBytes = ruleLimit - 21;
    for (const { replacement, asciiLength } of specialKeyCases) {
      const exactConfig = buildConfig(exactRuleBytes);
      exactConfig.d = replacePatternKeySuffix(exactConfig.d, asciiLength, replacement);
      expect(referenceJsonBytes(exactConfig)).toBe(configLimit);
      expect(
        RuntimeAgentContractSchema.safeParse(agentWithConfig({ permission: exactConfig })).success
      ).toBe(true);

      const overConfig = buildConfig(exactRuleBytes + 1);
      overConfig.d = replacePatternKeySuffix(overConfig.d, asciiLength, replacement);
      expect(referenceJsonBytes(overConfig)).toBe(configLimit + 1);
      expectAgentIssue(
        RuntimeAgentContractSchema.safeParse(agentWithConfig({ permission: overConfig })),
        message
      );
    }
  });

  test('reports a per-rule size failure before the aggregate config size failure', () => {
    const ruleLimit = RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES;
    const config = {
      a: patternRuleWithBytes(ruleLimit),
      b: patternRuleWithBytes(ruleLimit),
      c: patternRuleWithBytes(ruleLimit),
      d: patternRuleWithBytes(ruleLimit + 1),
    };
    expect(referenceJsonBytes(config)).toBeGreaterThan(
      RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES
    );
    const result = RuntimeAgentContractSchema.safeParse(agentWithConfig({ permission: config }));
    expectAgentIssue(result, `Permission rules must serialize to at most ${ruleLimit} bytes`);
    expect(result.error?.issues[0]?.path).toEqual(['config', 'permission', 'd']);
  });

  test('validates options and permissions without JSON allocations', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const result = RuntimeAgentContractSchema.safeParse(
        agentWithConfig({
          options: { text: 'é€😀\ud800"\\\n', nested: { flag: true, count: 2 } },
          permission: { bash: { 'git *': 'allow', 'rm *': 'deny' }, edit: 'ask' },
        })
      );
      expect(result.success).toBe(true);
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
      encodeSpy.mockRestore();
    }
  });
});
