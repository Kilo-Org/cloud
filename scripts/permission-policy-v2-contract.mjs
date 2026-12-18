import { parseSync } from 'oxc-parser';
import * as z from 'zod';

export const documentLimit = 32 * 1024;
export const responseLimit = 256 * 1024;
export const bytes = value => Buffer.byteLength(JSON.stringify(value));

export const action = z.enum(['allow', 'ask', 'deny']);
const pattern = z
  .string()
  .min(1)
  .max(512)
  .regex(/\S/)
  .refine(value => !/\p{Cc}/u.test(value));
export const rule = z.strictObject({ pattern, action });
export const ruleList = item => z.array(item).max(100);
const toolKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.*:-]+$/);
const toolEntry = z.union([
  action,
  z.strictObject({ rules: ruleList(rule), fallback: action.optional() }),
]);
const tools = z
  .unknown()
  .refine(
    value => value === null || typeof value !== 'object' || !Object.hasOwn(value, '__proto__')
  )
  .pipe(z.record(toolKey, toolEntry))
  .refine(
    value =>
      Object.keys(value).length <= 100 &&
      (!Object.hasOwn(value, 'bash') || typeof value.bash === 'string')
  );

const remotePattern = pattern.refine(value => {
  const parts = /^(https?:\/\/[^/?#@*\\\s]+)(\/[A-Za-z0-9._~!$&'()*+,;=:@/%-]*)?$/i.exec(value);
  if (!parts || /%(?![\da-f]{2})/i.test(value)) return false;
  const [, origin, path = '/'] = parts;
  if (origin.endsWith(':')) return false;
  const url = URL.parse(origin);
  return url !== null && !/["*`{}]/.test(url.hostname) && !/\/(?:\.|%2e){1,2}(?=\/|$)/i.test(path);
});
const category = item => z.strictObject({ fallback: action, rules: ruleList(item) });
const shell = (identifier, max) =>
  z.strictObject({
    allowed_shells: z
      .array(identifier)
      .max(max)
      .refine(ids => new Set(ids).size === ids.length),
    fallback: action,
    rules: ruleList(rule),
  });
const fields = shellBlock => ({
  unrestricted_mode: z.enum(['allow', 'deny']).optional(),
  tools: tools.optional(),
  shell: shellBlock.optional(),
  mcp_tools: category(
    rule.extend({ server: z.strictObject({ url: remotePattern }).optional() })
  ).optional(),
  custom_tools: category(
    rule.extend({ source: z.enum(['plugin', 'project']).optional() })
  ).optional(),
});
const os = z.enum(['linux', 'macos', 'windows']);
const authoredFields = z.strictObject(fields(shell(z.enum(['bash', 'powershell', 'zsh']), 3)));
export const layer = z
  .strictObject({
    schema_version: z.literal(2),
    ...fields(shell(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), 16)),
  })
  .refine(value => bytes(value) <= documentLimit);

const configuration = flag =>
  z.strictObject({
    disable_auto_approve: flag.optional(),
    disable_telemetry: flag.optional(),
    hide_session_dollar_values: flag.optional(),
    disable_client_byok: flag.optional(),
  });
export const authored = {
  agent_permissions: authoredFields
    .extend({ by_os: z.partialRecord(os, authoredFields).optional() })
    .refine(value => bytes(value) <= documentLimit),
  client_configuration: configuration(z.boolean()),
};
export const stored = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agent_permissions'),
    schema_version: z.literal(2),
    document: authored.agent_permissions,
  }),
  z.strictObject({
    kind: z.literal('client_configuration'),
    schema_version: z.literal(2),
    document: authored.client_configuration,
  }),
]);

const envelope = z.strictObject({
  organization_id: z.guid(),
  revision: z.int().nonnegative(),
  max_age_seconds: z.int().min(1).max(300),
});
export const response = z
  .discriminatedUnion('managed', [
    envelope.extend({
      managed: z.literal(false),
      schema_version: z.literal(1),
      policy: z.strictObject({}),
    }),
    envelope.extend({
      managed: z.literal(true),
      schema_version: z.literal(2),
      policy: z.strictObject({
        agent_permissions: z.strictObject({ layers: z.array(layer).min(1).max(202) }).optional(),
        client_configuration: configuration(z.literal(true))
          .refine(flags => Object.keys(flags).length > 0)
          .optional(),
      }),
    }),
  ])
  .refine(value => bytes(value) <= responseLimit);

function hasDuplicateKeys(node) {
  if (node.type === 'ArrayExpression') return node.elements.some(hasDuplicateKeys);
  if (node.type !== 'ObjectExpression') return false;
  const keys = new Set();
  for (const { key, value } of node.properties) {
    if (keys.has(key.value) || hasDuplicateKeys(value)) return true;
    keys.add(key.value);
  }
  return false;
}

function decodeEncoded(json, schema, maxBytes) {
  if (Buffer.byteLength(json) > maxBytes) return null;
  let data;
  try {
    data = JSON.parse(json);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = parseSync('contract.js', `(${json})`);
  if (parsed.errors.length > 0 || hasDuplicateKeys(parsed.program.body[0].expression.expression)) {
    return null;
  }
  const result = schema.safeParse(data);
  return result.success ? result.data : null;
}

export function acceptsEncoded(json, schema, maxBytes = Infinity) {
  return decodeEncoded(json, schema, maxBytes) !== null;
}

export function parsePermissionPolicyResponse(json) {
  return decodeEncoded(json, response, responseLimit);
}
