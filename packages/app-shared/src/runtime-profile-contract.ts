import { agentPermissionActionSchema } from '@kilocode/session-ingest-contracts';
import type { RefinementCtx } from 'zod';

/**
 * Runtime-neutral agent config bounds shared by profile storage, profile
 * import, and runtime schemas. The isolated cloud-agent-next wrapper mirrors
 * these literals in `src/shared/runtime-profile.ts`; parity tests guard drift.
 */
export const MAX_AGENT_PROMPT_LENGTH = 50_000;
export const MAX_AGENT_MODEL_LENGTH = 200;
/** Runtime command names are intentionally allowed to be longer than profile ones. */
export const MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH = 100;

export const MAX_PERMISSION_TOOL_ENTRIES = 64;
export const MAX_PERMISSION_PATTERN_ENTRIES = 128;
export const MAX_PERMISSION_KEY_LENGTH = 256;
export const MAX_PERMISSION_RULE_JSON_BYTES = 16 * 1024;
export const MAX_PERMISSION_CONFIG_JSON_BYTES = 64 * 1024;

export const MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS = 64;
export const MAX_AGENT_OPTIONS_TOTAL_NODES = 2048;
export const MAX_AGENT_OPTIONS_KEY_LENGTH = 256;
export const MAX_AGENT_OPTIONS_NESTING_DEPTH = 32;
export const MAX_AGENT_OPTIONS_JSON_BYTES = 64 * 1024;

const jsonByteEncoder = new TextEncoder();

export function serializedJsonByteLength(value: unknown): number {
  return jsonByteEncoder.encode(JSON.stringify(value) ?? '').length;
}

export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function permissionRuleIssue(rule: unknown): string | null {
  if (rule === null || agentPermissionActionSchema.safeParse(rule).success) return null;
  if (!isPlainJsonObject(rule)) {
    return 'Permission rules must be an action, null, or a pattern map';
  }
  const keys = Object.keys(rule);
  if (keys.length > MAX_PERMISSION_PATTERN_ENTRIES) {
    return `Permission rules may contain at most ${MAX_PERMISSION_PATTERN_ENTRIES} patterns`;
  }
  if (keys.some(key => key.length > MAX_PERMISSION_KEY_LENGTH)) {
    return `Permission keys may be at most ${MAX_PERMISSION_KEY_LENGTH} characters`;
  }
  for (const key of keys) {
    const action = rule[key];
    if (action !== null && !agentPermissionActionSchema.safeParse(action).success) {
      return 'Permission rule values must be an action or null';
    }
  }
  if (serializedJsonByteLength(rule) > MAX_PERMISSION_RULE_JSON_BYTES) {
    return `Permission rules must serialize to at most ${MAX_PERMISSION_RULE_JSON_BYTES} bytes`;
  }
  return null;
}

export function permissionConfigIssues(
  permission: Record<string, unknown>,
  ctx: RefinementCtx
): void {
  const keys = Object.keys(permission);
  if (keys.length > MAX_PERMISSION_TOOL_ENTRIES) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config may contain at most ${MAX_PERMISSION_TOOL_ENTRIES} tools`,
    });
    return;
  }
  if (keys.some(key => key.length > MAX_PERMISSION_KEY_LENGTH)) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission keys may be at most ${MAX_PERMISSION_KEY_LENGTH} characters`,
    });
    return;
  }
  for (const key of keys) {
    const issue = permissionRuleIssue(permission[key]);
    if (issue !== null) {
      ctx.addIssue({ code: 'custom', path: [key], message: issue });
      return;
    }
  }
  if (serializedJsonByteLength(permission) > MAX_PERMISSION_CONFIG_JSON_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config must serialize to at most ${MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`,
    });
  }
}

type AgentOptionStackEntry =
  | { kind: 'value'; value: unknown; depth: number }
  | { kind: 'leave'; value: object };

/**
 * Validate an agent `options` bag iteratively. Rejects non-JSON values,
 * active reference cycles, excessive nesting, key/node counts, key lengths,
 * and serialized byte size. Budgets are checked before children are queued
 * and bytes are accumulated during traversal, so oversized payloads do not
 * allocate a stack entry per item or trigger a full serialization.
 */
export function validateAgentOptions(root: Record<string, unknown>): string | null {
  const topLevelKeys = Object.keys(root);
  if (topLevelKeys.length > MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS) {
    return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS} top-level keys`;
  }

  const active = new Set<object>();
  let nodes = 0;
  let queued = 1;
  let bytes = 0;
  const stack: AgentOptionStackEntry[] = [{ kind: 'value', value: root, depth: 0 }];

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) continue;
    if (entry.kind === 'leave') {
      active.delete(entry.value);
      continue;
    }
    queued -= 1;
    nodes += 1;
    if (nodes > MAX_AGENT_OPTIONS_TOTAL_NODES) {
      return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
    }

    const { value, depth } = entry;
    if (value === null) {
      bytes += 4;
    } else if (typeof value === 'string') {
      if (value.length + 2 > MAX_AGENT_OPTIONS_JSON_BYTES - bytes) {
        return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
      }
      bytes += serializedJsonByteLength(value);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'Agent options must contain only JSON-compatible values';
      bytes += String(value).length;
    } else if (typeof value === 'boolean') {
      bytes += value ? 4 : 5;
    } else if (typeof value === 'object') {
      if (active.has(value)) return 'Agent options must not contain cycles';
      active.add(value);
      stack.push({ kind: 'leave', value });
      if (depth >= MAX_AGENT_OPTIONS_NESTING_DEPTH) {
        return `Agent options may not nest deeper than ${MAX_AGENT_OPTIONS_NESTING_DEPTH} levels`;
      }

      if (Array.isArray(value)) {
        if (nodes + queued + value.length > MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, value.length - 1);
        if (bytes + value.length > MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        const items: readonly unknown[] = value;
        for (let index = items.length - 1; index >= 0; index -= 1) {
          stack.push({ kind: 'value', value: items[index], depth: depth + 1 });
        }
        queued += value.length;
      } else if (isPlainJsonObject(value)) {
        const keys = Object.keys(value);
        if (nodes + queued + keys.length > MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, keys.length - 1);
        if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        for (const key of keys.reverse()) {
          if (key.length > MAX_AGENT_OPTIONS_KEY_LENGTH) {
            return `Agent option keys may be at most ${MAX_AGENT_OPTIONS_KEY_LENGTH} characters`;
          }
          bytes += serializedJsonByteLength(key) + 1;
          if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
            return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
          }
          stack.push({ kind: 'value', value: value[key], depth: depth + 1 });
        }
        queued += keys.length;
      } else {
        return 'Agent options must contain only JSON-compatible values';
      }
    } else {
      return 'Agent options must contain only JSON-compatible values';
    }

    if (bytes > MAX_AGENT_OPTIONS_JSON_BYTES) {
      return `Agent options must serialize to at most ${MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
    }
  }

  return null;
}
