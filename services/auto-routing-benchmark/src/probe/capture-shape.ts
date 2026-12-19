import * as z from 'zod';
import type { ProbeEndpoint } from './family';
import { PROBE_EFFORT_PLACEHOLDER } from './request';

// Encrypted reasoning lets a later turn carry the model's reasoning; the pinned CLI asks
// for it on every Responses request (gateway pilot, CLI 7.8.27).
const RESPONSES_INCLUDE = ['reasoning.encrypted_content'];

const ENDPOINT_SUFFIX = {
  chat: '/chat/completions',
  responses: '/responses',
  anthropic: '/messages',
} as const satisfies Record<ProbeEndpoint, string>;

export function captureEndpointSuffix(endpoint: ProbeEndpoint) {
  return ENDPOINT_SUFFIX[endpoint];
}

// Only whole-token values are replaced: the model id and the request day anywhere, the
// effort only inside the reasoning params (the word "high" also occurs in prose).
export function replaceStrings(
  value: unknown,
  replacements: readonly (readonly [string, string])[]
): unknown {
  if (typeof value === 'string') {
    return replacements.reduce((result, [from, to]) => result.replaceAll(from, to), value);
  }
  if (Array.isArray(value)) return value.map(entry => replaceStrings(entry, replacements));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, replaceStrings(entry, replacements)])
    );
  }
  return value;
}

type CaptureShape = {
  suffix: string;
  systemItem: Record<string, unknown> | undefined;
  systemRole: string | undefined;
  body: Record<string, unknown>;
  variantParams: Record<string, unknown> | null;
  variantOwned: readonly string[];
  fixedParams: Record<string, unknown>;
  toolBlockParams: Record<string, unknown>;
};

function roleOf(item: Record<string, unknown> | undefined): string | undefined {
  return typeof item?.role === 'string' ? item.role : undefined;
}

// The Messages API marks its tool blocks for prompt caching; the probe sends the same
// marker so its request stays comparable.
function anthropicToolBlockParams(body: Record<string, unknown>): Record<string, unknown> {
  const blocks = z
    .array(z.record(z.string(), z.unknown()))
    .parse(body.messages)
    .flatMap(message =>
      Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : []
    );
  const block = blocks.find(
    candidate => candidate.type === 'tool_use' || candidate.type === 'tool_result'
  );
  return Object.fromEntries(
    Object.entries(block ?? {}).filter(
      ([name]) => !['type', 'id', 'name', 'input', 'tool_use_id', 'content'].includes(name)
    )
  );
}

// The loopback catalog does not apply variant options, so a Messages request is recorded
// the way the CLI builds it in production: the catalog variant becomes `thinking.type`
// and `output_config.effort` (packages/opencode/src/kilocode/provider-options.ts +
// @ai-sdk/anthropic 3.0.111). `none` disables thinking and sends no effort.
function anthropicBody(
  body: Record<string, unknown>,
  effort: string | null
): Record<string, unknown> {
  if (effort === null) return body;
  if (effort === 'none') {
    const { output_config: _outputConfig, ...rest } = body;
    return { ...rest, thinking: { type: 'disabled' } };
  }
  return { ...body, thinking: { type: 'adaptive' }, output_config: { effort } };
}

/** Complete capture-time request shape for one endpoint family and representative effort. */
export function captureRequestShape(input: {
  endpoint: ProbeEndpoint;
  effort: string | null;
  body: Record<string, unknown>;
}): CaptureShape {
  const { endpoint, effort, body } = input;
  const shape: CaptureShape = {
    suffix: ENDPOINT_SUFFIX[endpoint],
    systemItem: undefined,
    systemRole: undefined,
    body,
    variantParams: null,
    variantOwned: ['reasoning'],
    fixedParams: {},
    toolBlockParams: {},
  };
  if (endpoint === 'anthropic') {
    return {
      ...shape,
      systemItem: { role: 'system', content: body.system },
      systemRole: 'system',
      body: anthropicBody(body, effort),
      // Messages families carry their variant as the derived `thinking`/`output_config`
      // shape, so nothing is left in the template's params.
      variantOwned: ['thinking', 'output_config'],
      fixedParams: { thinking: { type: 'disabled' } },
      toolBlockParams: anthropicToolBlockParams(body),
    };
  }
  if (endpoint === 'responses') {
    const items = Array.isArray(body.input) ? (body.input as Record<string, unknown>[]) : [];
    const systemItem = items[0];
    if (effort !== null) {
      // The Responses path of the loopback catalog drops reasoning, so those families record
      // the shape the pinned CLI sends in production with an effort pair: `reasoning.effort`
      // plus encrypted reasoning, and the prompt in the developer role. The gateway pilot's
      // meta/muse-ember requests (CLI 7.8.27) are the reference.
      return {
        ...shape,
        systemItem,
        systemRole: 'developer',
        body: {
          ...body,
          reasoning: { effort },
          include: RESPONSES_INCLUDE,
          input: [{ ...systemItem, role: 'developer' }, ...items.slice(1)],
        },
        variantParams: {
          reasoning: { effort: PROBE_EFFORT_PLACEHOLDER },
          include: RESPONSES_INCLUDE,
        },
      };
    }
    const capturedReasoning = body.reasoning ?? null;
    return {
      ...shape,
      systemItem,
      systemRole: roleOf(systemItem),
      variantParams: capturedReasoning === null ? null : { reasoning: capturedReasoning },
    };
  }
  const messages = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
  const systemItem = messages[0];
  const capturedReasoning = body.reasoning ?? null;
  return {
    ...shape,
    systemItem,
    systemRole: roleOf(systemItem),
    variantParams:
      capturedReasoning === null
        ? null
        : (replaceStrings(
            { reasoning: capturedReasoning },
            effort === null ? [] : [[effort, PROBE_EFFORT_PLACEHOLDER]]
          ) as Record<string, unknown>),
  };
}
