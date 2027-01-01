import { describe, expect, test, vi } from 'vitest';
import { RUNTIME_LIMITS, RuntimeAgentContractSchema } from './runtime-contract';

const nativeEncoder = new TextEncoder();

function nativeJsonByteLength(value: unknown): number {
  return nativeEncoder.encode(JSON.stringify(value) ?? '').length;
}

function agent(config: Record<string, unknown>): Record<string, unknown> {
  return { slug: 'reviewer', name: 'Reviewer', config };
}

function collectedIssueMessages(issues: unknown): string[] {
  const messages: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.message === 'string') messages.push(record.message);
    if (record.issues !== undefined) visit(record.issues);
    if (record.unionErrors !== undefined) visit(record.unionErrors);
    if (record.errors !== undefined) visit(record.errors);
  };
  visit(issues);
  return messages;
}

function expectRejected(value: unknown, message: string): void {
  const result = RuntimeAgentContractSchema.safeParse(value);
  expect(result.success).toBe(false);
  if (result.success) return;
  expect(collectedIssueMessages(result.error.issues)).toContain(message);
}

/**
 * Build a permission pattern map of exactly `target` JSON bytes using 64
 * unique keys whose shared marker exercises JSON escaping and UTF-8 encoding.
 */
function ruleOfByteLength(target: number, marker = ''): Record<string, string> {
  const entries = 64;
  const markerBytes = nativeJsonByteLength(marker) - 2;
  const totalAsciiChars = target - 1 - entries * (markerBytes + 11);
  const baseLength = Math.floor(totalAsciiChars / entries);
  const remainder = totalAsciiChars % entries;
  const rule: Record<string, string> = {};
  for (let index = 0; index < entries; index += 1) {
    const asciiLength = baseLength + (index < remainder ? 1 : 0);
    const suffix = `-${String(index).padStart(3, '0')}`;
    const key = `${marker}${'k'.repeat(asciiLength - suffix.length)}${suffix}`;
    rule[key] = 'allow';
  }
  return rule;
}

describe('runtime contract validation', () => {
  test('matches native JSON byte accounting for option string boundaries', () => {
    const wrapperBytes = nativeJsonByteLength({ payload: '' });
    const specialStrings = [
      '"',
      '\\',
      '\b',
      '\f',
      '\n',
      '\r',
      '\t',
      '\u0000',
      '\u001f',
      '\u007f',
      '\u0080',
      '\u07ff',
      '\u0800',
      '\u2028',
      '😀',
      '\ud800',
      '\udfff',
    ];

    for (const special of specialStrings) {
      const specialBytes = nativeJsonByteLength(special) - 2;
      const fillLength = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES - wrapperBytes - specialBytes;
      const atLimit = { payload: 'x'.repeat(fillLength) + special };
      expect(nativeJsonByteLength(atLimit)).toBe(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES);
      expect(RuntimeAgentContractSchema.safeParse(agent({ options: atLimit })).success).toBe(true);

      const overLimit = { payload: 'x'.repeat(fillLength + 1) + special };
      expect(nativeJsonByteLength(overLimit)).toBe(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES + 1);
      expectRejected(
        agent({ options: overLimit }),
        `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`
      );
    }
  });

  test('matches native JSON byte accounting for nested options keys and values', () => {
    const nested = {
      'quote"': 'value',
      'line\n': { 'slash\\': [1, true, null, false, -2.5] },
      'astral😀': '\ud800\u0000\u007f',
      emptyObject: {},
      emptyArray: [],
      pad: '',
    };
    const fillLength = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES - nativeJsonByteLength(nested);
    const atLimit = { ...nested, pad: 'x'.repeat(fillLength) };
    expect(nativeJsonByteLength(atLimit)).toBe(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES);
    expect(RuntimeAgentContractSchema.safeParse(agent({ options: atLimit })).success).toBe(true);

    const overLimit = { ...nested, pad: 'x'.repeat(fillLength + 1) };
    expect(nativeJsonByteLength(overLimit)).toBe(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES + 1);
    expectRejected(
      agent({ options: overLimit }),
      `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`
    );
  });

  test('enforces option nesting, node, cycle, key and value limits with existing messages', () => {
    let nested: unknown = 'leaf';
    for (let depth = 0; depth < RUNTIME_LIMITS.MAX_AGENT_OPTIONS_NESTING_DEPTH; depth += 1) {
      nested = { a: nested };
    }
    expect(RuntimeAgentContractSchema.safeParse(agent({ options: nested })).success).toBe(true);
    expectRejected(
      agent({ options: { a: nested } }),
      `Agent options may not nest deeper than ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_NESTING_DEPTH} levels`
    );

    const allowedItems = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES - 2;
    expect(
      RuntimeAgentContractSchema.safeParse(
        agent({ options: { list: Array.from({ length: allowedItems }, () => 0) } })
      ).success
    ).toBe(true);
    expectRejected(
      agent({ options: { list: Array.from({ length: allowedItems + 1 }, () => 0) } }),
      `Agent options may contain at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES} values`
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectRejected(agent({ options: cyclic }), 'Agent options must not contain cycles');

    expectRejected(
      agent({ options: { ['k'.repeat(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH + 1)]: 'v' } }),
      `Agent option keys may be at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH} characters`
    );
    expectRejected(
      agent({ options: { value: Number.POSITIVE_INFINITY } }),
      'Agent options must contain only JSON-compatible values'
    );
    expectRejected(
      agent({ options: { value: undefined } }),
      'Agent options must contain only JSON-compatible values'
    );
  });

  test('matches native JSON byte accounting for escaped permission rule keys', () => {
    const marker = '😀"\n\u0000\\';
    const atLimit = ruleOfByteLength(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES, marker);
    expect(nativeJsonByteLength(atLimit)).toBe(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES);
    expect(
      RuntimeAgentContractSchema.safeParse(agent({ permission: { bash: atLimit } })).success
    ).toBe(true);

    const overLimit = ruleOfByteLength(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES + 1, marker);
    expect(nativeJsonByteLength(overLimit)).toBe(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES + 1);
    expectRejected(
      agent({ permission: { bash: overLimit } }),
      `Permission rules must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES} bytes`
    );
  });

  test('matches native JSON byte accounting for permission configs', () => {
    const ruleBudget = RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES - 25;
    const firstRuleSize = RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES;
    const lastRuleSize = ruleBudget - firstRuleSize * 3;
    const atLimit = {
      t0: ruleOfByteLength(firstRuleSize),
      t1: ruleOfByteLength(firstRuleSize),
      t2: ruleOfByteLength(firstRuleSize),
      t3: ruleOfByteLength(lastRuleSize),
    };
    expect(nativeJsonByteLength(atLimit)).toBe(RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES);
    expect(RuntimeAgentContractSchema.safeParse(agent({ permission: atLimit })).success).toBe(true);

    const overLimit = {
      ...atLimit,
      t3: ruleOfByteLength(lastRuleSize + 1),
    };
    expect(nativeJsonByteLength(overLimit)).toBe(
      RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES + 1
    );
    expectRejected(
      agent({ permission: overLimit }),
      `Permission config must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`
    );
  });

  test('counts escaped permission config keys and action values like native serialization', () => {
    const keys = Array.from(
      { length: 43 },
      (_, index) => `${'\ud800'.repeat(252)}${String(index).padStart(4, '0')}`
    );
    const accepted = Object.fromEntries(keys.slice(0, 42).map(key => [key, 'allow']));
    const rejected = Object.fromEntries(keys.map(key => [key, 'allow']));
    expect(nativeJsonByteLength(accepted)).toBeLessThan(
      RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES
    );
    expect(nativeJsonByteLength(rejected)).toBeGreaterThan(
      RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES
    );
    expect(RuntimeAgentContractSchema.safeParse(agent({ permission: accepted })).success).toBe(
      true
    );
    expectRejected(
      agent({ permission: rejected }),
      `Permission config must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`
    );
  });

  test('preserves permission limit validation order and messages', () => {
    expectRejected(
      agent({ permission: { edit: 'maybe' } }),
      'Permission rules must be an action, null, or a pattern map'
    );
    expectRejected(
      agent({ permission: { bash: { 'git *': 'maybe' } } }),
      'Permission rule values must be an action or null'
    );
    expectRejected(
      agent({ permission: { edit: new Date() } }),
      'Permission rules must be an action, null, or a pattern map'
    );
    expectRejected(
      agent({
        permission: { ['k'.repeat(RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH + 1)]: 'allow' },
      }),
      `Permission keys may be at most ${RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH} characters`
    );
    expectRejected(
      agent({
        permission: Object.fromEntries(
          Array.from({ length: RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES + 1 }, (_, index) => [
            `p-${index}`,
            'allow',
          ])
        ),
      }),
      `Permission config may contain at most ${RUNTIME_LIMITS.MAX_PERMISSION_TOOL_ENTRIES} tools`
    );
    expectRejected(
      agent({
        permission: {
          bash: Object.fromEntries(
            Array.from(
              { length: RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES + 1 },
              (_, index) => [`p-${index}`, 'allow']
            )
          ),
        },
      }),
      `Permission rules may contain at most ${RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES} patterns`
    );
    expectRejected(
      agent({
        permission: {
          bash: { ['p'.repeat(RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH + 1)]: 'allow' },
        },
      }),
      `Permission keys may be at most ${RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH} characters`
    );
  });

  test('falls back to native serialization for plain objects with toJSON', () => {
    const oversized = { a: 'allow' } as Record<string, unknown>;
    Object.defineProperty(oversized, 'toJSON', {
      value: () => ({ huge: 'x'.repeat(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES) }),
      enumerable: false,
    });
    expectRejected(
      agent({ permission: { bash: oversized } }),
      `Permission rules must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES} bytes`
    );

    const omitted = { a: 'allow' } as Record<string, unknown>;
    Object.defineProperty(omitted, 'toJSON', { value: () => undefined, enumerable: false });
    expect(
      RuntimeAgentContractSchema.safeParse(agent({ permission: { bash: omitted } })).success
    ).toBe(true);
  });

  test('validates ordinary permissions and options without allocating encoder buffers', () => {
    const sample = agent({
      permission: {
        edit: 'deny',
        bash: { 'git *': 'allow', 'rm *': 'deny' },
      },
      options: {
        model: 'anthropic/claude-sonnet-4',
        nested: { list: [1, true, null, 'text'] },
      },
    });
    const result = RuntimeAgentContractSchema.safeParse(sample);
    expect(result.success).toBe(true);

    const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      for (let iteration = 0; iteration < 20; iteration += 1) {
        expect(RuntimeAgentContractSchema.safeParse(sample).success).toBe(true);
      }
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });
});
