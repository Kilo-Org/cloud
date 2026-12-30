import * as z from 'zod';
import {
  compactJsonByteLength,
  MAX_PERMISSION_POLICY_BYTES,
  MAX_PERMISSION_POLICY_LAYERS,
  MAX_PERMISSION_POLICY_RULES,
  MAX_PERMISSION_POLICY_TOOLS,
  PERMISSION_POLICY_EXECUTION_OSES,
  PermissionPolicyActionSchema,
  PermissionPolicyPatternSchema,
  PermissionPolicyRuleSchema,
  PermissionPolicyRulesSchema,
  PermissionPolicyToolKeySchema,
  PermissionPolicyToolRuleSchema,
} from './permission-policy.schema';

export const NAMED_POLICY_V2_SCHEMA_VERSION = 2;
export const CUSTOM_TOOL_SOURCES = ['plugin', 'project'] as const;
export type CustomToolSource = (typeof CUSTOM_TOOL_SOURCES)[number];

const MAX_LAYERS = 2 * MAX_PERMISSION_POLICY_LAYERS;

const action = PermissionPolicyActionSchema;
const pattern = PermissionPolicyPatternSchema;
const basicRule = PermissionPolicyRuleSchema;
const basicRules = PermissionPolicyRulesSchema;
const toolKey = PermissionPolicyToolKeySchema;
const toolEntry = PermissionPolicyToolRuleSchema;
const tools = z
  .unknown()
  // Zod records skip __proto__ before validating the key.
  .refine(
    value =>
      value !== null &&
      typeof value === 'object' &&
      !Object.hasOwn(value, '__proto__') &&
      Object.keys(value).length <= MAX_PERMISSION_POLICY_TOOLS,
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
        .max(MAX_PERMISSION_POLICY_RULES),
    })
    .optional(),
  custom_tools: z
    .strictObject({
      fallback: action,
      rules: z
        .array(basicRule.extend({ source: z.enum(CUSTOM_TOOL_SOURCES).optional() }))
        .max(MAX_PERMISSION_POLICY_RULES),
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
  return compactJsonByteLength(value) <= MAX_PERMISSION_POLICY_BYTES;
}

const authoredPermissionSet = z.strictObject({
  ...permissionFields,
  shell: shellBlock(z.enum(['bash', 'powershell', 'zsh']), 3).optional(),
});

const byOsFields = Object.fromEntries(
  PERMISSION_POLICY_EXECUTION_OSES.map(os => [os, authoredPermissionSet.optional()])
) as Record<
  (typeof PERMISSION_POLICY_EXECUTION_OSES)[number],
  z.ZodOptional<typeof authoredPermissionSet>
>;

export const AgentPermissionsV2DocumentSchema = authoredPermissionSet
  .extend({ by_os: z.strictObject(byOsFields).optional() })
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
