import * as z from 'zod';
import { MAX_PERMISSION_POLICY_BYTES } from './permission-policy.schema';

export const NAMED_POLICY_V2_SCHEMA_VERSION = 2;

const MAX_RULES = 100;
const MAX_TOOLS = 100;
const MAX_LAYERS = 202;
const utf8 = new TextEncoder();

const action = z.enum(['allow', 'ask', 'deny']);
const pattern = z
  .string()
  .refine(
    value => value.length <= 512 && /\S/.test(value) && !/\p{Cc}/u.test(value),
    'Expected a nonblank pattern of up to 512 UTF-16 code units without control characters'
  );
const basicRule = z.strictObject({ pattern, action });
const basicRules = z.array(basicRule).max(MAX_RULES);

const toolKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.*:-]+$/);
const toolEntry = z.union([
  action,
  z.strictObject({ rules: basicRules, fallback: action.optional() }),
]);
const tools = z
  .unknown()
  // Zod records skip __proto__ before validating the key.
  .refine(
    value =>
      value !== null &&
      typeof value === 'object' &&
      !Object.hasOwn(value, '__proto__') &&
      Object.keys(value).length <= MAX_TOOLS,
    'Invalid tool map or too many tool permissions'
  )
  .pipe(z.record(toolKey, toolEntry))
  .refine(
    value => !Object.hasOwn(value, 'bash') || typeof value.bash === 'string',
    'Use the shell block for Bash command rules'
  );

const remoteUrlPattern = pattern.refine(value => {
  const parts = /^(https?:\/\/[^/?#@*\\\s]+)(\/[A-Za-z0-9._~!$&'()*+,;=:@/%-]*)?$/i.exec(value);
  if (!parts || /%(?![\da-f]{2})/i.test(value)) return false;

  const [, origin, path = '/'] = parts;
  if (origin.endsWith(':')) return false;
  const url = URL.parse(origin);
  return url !== null && !/["*`{}]/.test(url.hostname) && !/\/(?:\.|%2e){1,2}(?=\/|$)/i.test(path);
}, 'Invalid remote URL pattern');

const permissionFields = {
  unrestricted_mode: z.enum(['allow', 'deny']).optional(),
  tools: tools.optional(),
  mcp_tools: z
    .strictObject({
      fallback: action,
      rules: z
        .array(basicRule.extend({ server: z.strictObject({ url: remoteUrlPattern }).optional() }))
        .max(MAX_RULES),
    })
    .optional(),
  custom_tools: z
    .strictObject({
      fallback: action,
      rules: z
        .array(basicRule.extend({ source: z.enum(['plugin', 'project']).optional() }))
        .max(MAX_RULES),
    })
    .optional(),
};

function shellBlock<T extends z.ZodType<string>>(identifier: T, max: number) {
  return z.strictObject({
    allowed_shells: z
      .array(identifier)
      .max(max)
      .refine(ids => new Set(ids).size === ids.length, 'Duplicate shell identifier'),
    fallback: action,
    rules: basicRules,
  });
}

function fitsPolicySize(value: object) {
  return utf8.encode(JSON.stringify(value)).length <= MAX_PERMISSION_POLICY_BYTES;
}

const authoredPermissionSet = z.strictObject({
  ...permissionFields,
  shell: shellBlock(z.enum(['bash', 'powershell', 'zsh']), 3).optional(),
});

export const AgentPermissionsV2DocumentSchema = authoredPermissionSet
  .extend({
    by_os: z
      .strictObject({
        linux: authoredPermissionSet.optional(),
        macos: authoredPermissionSet.optional(),
        windows: authoredPermissionSet.optional(),
      })
      .optional(),
  })
  .refine(fitsPolicySize, 'Policy too large');

const selectedPermissionLayer = z
  .strictObject({
    schema_version: z.literal(NAMED_POLICY_V2_SCHEMA_VERSION),
    ...permissionFields,
    shell: shellBlock(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), 16).optional(),
  })
  .refine(fitsPolicySize, 'Policy layer too large');

export const MemberAgentPermissionsV2Schema = z.strictObject({
  layers: z.array(selectedPermissionLayer).min(1).max(MAX_LAYERS),
});
