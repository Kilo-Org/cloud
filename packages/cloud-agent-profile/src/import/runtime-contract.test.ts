import { describe, expect, test, vi } from 'vitest';
import { RUNTIME_LIMITS, RuntimeAgentContractSchema } from './runtime-contract';

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function parseAgentConfig(config: Record<string, unknown>) {
  return RuntimeAgentContractSchema.safeParse({
    slug: 'reviewer',
    name: 'Reviewer',
    config,
  });
}

type CollectedIssue = { path: PropertyKey[]; message: string };

function collectIssues(error: { issues: unknown[] }): CollectedIssue[] {
  const issues: CollectedIssue[] = [];
  const visit = (value: unknown, inheritedPath: PropertyKey[] = []): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, inheritedPath);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.message === 'string') {
      issues.push({
        path: Array.isArray(record.path) ? (record.path as PropertyKey[]) : inheritedPath,
        message: record.message,
      });
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === 'message' || key === 'path') continue;
      visit(child, inheritedPath);
    }
  };
  visit(error.issues);
  return issues;
}

const ESCAPED_SAMPLE =
  '"\\\b\f\n\r\t\u0000\u0001\u001f\u007f\u0080\u07ff\u0800é中😀\ud800\udc00\ud801x\udfff';

const ESCAPED_KEY_SAMPLE = '"\\\b\f\n\r\t\u0000\u001f\u007f\u0080\u07ff\u0800é中😀\ud801x\udfff';

const MAX_OPTION_KEY_LENGTH = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH;

function buildEscapedKeyObjectAtByteLength(
  targetBytes: number,
  value: string,
  serialize: (entries: Record<string, string>) => Record<string, unknown>
): Record<string, unknown> {
  const entries: Record<string, string> = {};
  const fillerPrefix = '\u0001'.repeat(25);
  for (let index = 0; ; index += 1) {
    const fillerKey = `${fillerPrefix}${index}`;
    const candidate = { ...entries, [fillerKey]: value };
    const base = serialize({ ...candidate, [`${ESCAPED_KEY_SAMPLE}a`]: value });
    const baseBytes = jsonByteLength(base);
    if (baseBytes > targetBytes) {
      throw new Error(`Cannot build object at ${targetBytes} bytes`);
    }
    const extra = targetBytes - baseBytes;
    const finalKey = `${ESCAPED_KEY_SAMPLE}${'a'.repeat(extra + 1)}`;
    if (finalKey.length <= MAX_OPTION_KEY_LENGTH) {
      const result = serialize({ ...candidate, [finalKey]: value });
      if (jsonByteLength(result) === targetBytes) return result;
    }
    entries[fillerKey] = value;
  }
}

function buildOptionsStringAtByteLength(targetBytes: number): Record<string, unknown> {
  const base = { text: ESCAPED_SAMPLE };
  const padding = targetBytes - jsonByteLength(base);
  if (padding < 0) throw new Error(`Cannot build options at ${targetBytes} bytes`);
  const options = { text: `${ESCAPED_SAMPLE}${'a'.repeat(padding)}` };
  if (jsonByteLength(options) !== targetBytes) {
    throw new Error(`Options fixture is not ${targetBytes} bytes`);
  }
  return options;
}

function buildOptionsWithEscapedKeysAtByteLength(targetBytes: number): Record<string, unknown> {
  return buildEscapedKeyObjectAtByteLength(targetBytes, '', entries => ({ n: entries }));
}

function buildPermissionRuleAtByteLength(targetBytes: number): Record<string, unknown> {
  const rule = buildEscapedKeyObjectAtByteLength(targetBytes, 'allow', entries => entries);
  if (jsonByteLength(rule) !== targetBytes) {
    throw new Error(`Permission rule fixture is not ${targetBytes} bytes`);
  }
  return rule;
}

function buildPermissionConfigAtByteLength(targetBytes: number): Record<string, unknown> {
  const maxRule = buildPermissionRuleAtByteLength(RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES);
  const permission: Record<string, unknown> = {
    r0: maxRule,
    r1: maxRule,
    r2: maxRule,
    r3: {},
  };
  const baseBytes = jsonByteLength(permission);
  const ruleBytes = targetBytes - baseBytes + jsonByteLength({});
  permission.r3 = buildPermissionRuleAtByteLength(ruleBytes);
  if (jsonByteLength(permission) !== targetBytes) {
    throw new Error(`Permission config fixture is not ${targetBytes} bytes`);
  }
  return permission;
}

describe('runtime contract JSON byte budgets', () => {
  test('matches JSON.stringify UTF-8 byte counts at option string boundaries', () => {
    const maxBytes = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES;
    const atLimit = buildOptionsStringAtByteLength(maxBytes);
    expect(parseAgentConfig({ options: atLimit }).success).toBe(true);

    const overLimit = buildOptionsStringAtByteLength(maxBytes + 1);
    const rejected = parseAgentConfig({ options: overLimit });
    expect(rejected.success).toBe(false);
    if (rejected.success) return;
    const message = `Agent options must serialize to at most ${maxBytes} bytes`;
    expect(collectIssues(rejected.error)).toContainEqual(
      expect.objectContaining({ path: ['config', 'options'], message })
    );
  });

  test('matches JSON.stringify UTF-8 byte counts at escaped option key boundaries', () => {
    const maxBytes = RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES;
    const atLimit = buildOptionsWithEscapedKeysAtByteLength(maxBytes);
    expect(parseAgentConfig({ options: atLimit }).success).toBe(true);

    const overLimit = buildOptionsWithEscapedKeysAtByteLength(maxBytes + 1);
    const rejected = parseAgentConfig({ options: overLimit });
    expect(rejected.success).toBe(false);
    if (rejected.success) return;
    const message = `Agent options must serialize to at most ${maxBytes} bytes`;
    expect(collectIssues(rejected.error)).toContainEqual(
      expect.objectContaining({ path: ['config', 'options'], message })
    );
  });

  test('matches JSON.stringify UTF-8 byte counts at permission rule boundaries', () => {
    const maxBytes = RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES;
    const atLimit = buildPermissionRuleAtByteLength(maxBytes);
    expect(parseAgentConfig({ permission: { bash: atLimit } }).success).toBe(true);

    const overLimit = buildPermissionRuleAtByteLength(maxBytes + 1);
    const rejected = parseAgentConfig({ permission: { bash: overLimit } });
    expect(rejected.success).toBe(false);
    if (rejected.success) return;
    const message = `Permission rules must serialize to at most ${maxBytes} bytes`;
    expect(collectIssues(rejected.error).map(issue => issue.message)).toContain(message);
  });

  test('matches JSON.stringify UTF-8 byte counts at permission config boundaries', () => {
    const maxBytes = RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES;
    const atLimit = buildPermissionConfigAtByteLength(maxBytes);
    expect(parseAgentConfig({ permission: atLimit }).success).toBe(true);

    const overLimit = buildPermissionConfigAtByteLength(maxBytes + 1);
    const rejected = parseAgentConfig({ permission: overLimit });
    expect(rejected.success).toBe(false);
    if (rejected.success) return;
    const message = `Permission config must serialize to at most ${maxBytes} bytes`;
    expect(collectIssues(rejected.error).map(issue => issue.message)).toContain(message);
  });

  test('accepts non-ASCII, escaped, surrogate-pair, and lone-surrogate values within budget', () => {
    const options = {
      [ESCAPED_KEY_SAMPLE]: ESCAPED_SAMPLE,
      nested: { [ESCAPED_KEY_SAMPLE]: [ESCAPED_SAMPLE, ESCAPED_SAMPLE] },
    };
    expect(jsonByteLength(options)).toBeLessThan(RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES);
    expect(parseAgentConfig({ options }).success).toBe(true);

    const permission = {
      [ESCAPED_KEY_SAMPLE]: { [ESCAPED_KEY_SAMPLE]: 'allow', deny: null },
    };
    expect(parseAgentConfig({ permission }).success).toBe(true);
  });
});

function measureValidationAllocations(config: Record<string, unknown>): {
  success: boolean;
  encodeCalls: number;
  stringifyCalls: number;
} {
  const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode');
  const stringifySpy = vi.spyOn(JSON, 'stringify');
  try {
    const success = parseAgentConfig(config).success;
    return {
      success,
      encodeCalls: encodeSpy.mock.calls.length,
      stringifyCalls: stringifySpy.mock.calls.length,
    };
  } finally {
    encodeSpy.mockRestore();
    stringifySpy.mockRestore();
  }
}

describe('runtime contract validation allocations', () => {
  test('validates options and permissions without TextEncoder or JSON.stringify allocations', () => {
    const options = {
      [ESCAPED_KEY_SAMPLE]: ESCAPED_SAMPLE.repeat(20),
      nested: { list: Array.from({ length: 20 }, () => ESCAPED_SAMPLE) },
    };
    const permission = {
      edit: 'deny',
      bash: { [ESCAPED_KEY_SAMPLE]: 'allow', 'git *': null },
    };

    const result = measureValidationAllocations({ options, permission });
    expect(result.success).toBe(true);
    expect(result.encodeCalls).toBe(0);
    expect(result.stringifyCalls).toBe(0);
  });

  test('rejects over-limit options and permissions without TextEncoder or JSON.stringify allocations', () => {
    const overLimitOptions = buildOptionsStringAtByteLength(
      RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES + 1
    );
    const overLimitEscapedOptions = buildOptionsWithEscapedKeysAtByteLength(
      RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES + 1
    );
    const overLimitRule = buildPermissionRuleAtByteLength(
      RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES + 1
    );
    const overLimitPermission = buildPermissionConfigAtByteLength(
      RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES + 1
    );
    const fixtures: Record<string, unknown>[] = [
      { options: overLimitOptions },
      { options: overLimitEscapedOptions },
      { permission: { bash: overLimitRule } },
      { permission: overLimitPermission },
    ];

    for (const config of fixtures) {
      const result = measureValidationAllocations(config);
      expect(result.success).toBe(false);
      expect(result.encodeCalls).toBe(0);
      expect(result.stringifyCalls).toBe(0);
    }
  });

  test('reads each permission rule value once when measuring nested budgets', () => {
    let reads = 0;
    const rule: Record<string, string> = {};
    Object.defineProperty(rule, 'git *', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return 'allow';
      },
    });

    expect(parseAgentConfig({ permission: { bash: rule } }).success).toBe(true);
    expect(reads).toBe(1);
  });
});
