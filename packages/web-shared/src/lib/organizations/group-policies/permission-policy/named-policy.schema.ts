import type { NamedOrganizationPolicyKind } from '@kilocode/db/schema-types';
import { createScanner } from 'jsonc-parser';
import * as z from 'zod';
import {
  AgentPermissionFields,
  compactJsonByteLength,
  MAX_MEMBER_PERMISSION_POLICY_BYTES,
  MAX_PERMISSION_POLICY_BYTES,
  PERMISSION_POLICY_EXECUTION_OSES,
  permissionPolicyEnvelope,
  utf8ByteLength,
} from './permission-policy.schema';
import {
  AgentPermissionsV2DocumentSchema,
  MemberAgentPermissionsV2Schema,
  NAMED_POLICY_V2_SCHEMA_VERSION,
} from './permission-policy-v2.schema';

export { NAMED_POLICY_V2_SCHEMA_VERSION };

export const NamedPolicyKindSchema = z.enum([
  'agent_permissions',
  'client_configuration',
] satisfies NamedOrganizationPolicyKind[]);

export const NAMED_POLICY_SCHEMA_VERSION = 1;
export const NAMED_POLICY_EXECUTION_OSES = PERMISSION_POLICY_EXECUTION_OSES;
export const MAX_AUTHORED_POLICY_JSON_BYTES = 2 * MAX_PERMISSION_POLICY_BYTES;
export const CLIENT_CONFIGURATION_FLAG_KEYS = [
  'disable_auto_approve',
  'disable_telemetry',
  'hide_session_dollar_values',
  'disable_client_byok',
] as const;

type ClientConfigurationFlagKey = (typeof CLIENT_CONFIGURATION_FLAG_KEYS)[number];

function clientConfigurationFlagFields<T extends z.ZodType>(flag: T) {
  return Object.fromEntries(
    CLIENT_CONFIGURATION_FLAG_KEYS.map(key => [key, flag.optional()])
  ) as Record<ClientConfigurationFlagKey, z.ZodOptional<T>>;
}

const agentPermissionSet = z.strictObject(AgentPermissionFields);
const agentPermissionsDocument = agentPermissionSet.extend({
  by_os: z.partialRecord(z.enum(NAMED_POLICY_EXECUTION_OSES), agentPermissionSet).optional(),
});
// False and omission are neutral; neither overrides a restriction from another policy.
const clientConfigurationDocument = z.strictObject(clientConfigurationFlagFields(z.boolean()));

export const EffectiveNamedClientConfigurationSchema = z.strictObject(
  clientConfigurationFlagFields(z.literal(true))
);

const agentPermissionsV1 = z.strictObject({
  kind: z.literal('agent_permissions'),
  document: agentPermissionsDocument,
});
const clientConfigurationV1 = z.strictObject({
  kind: z.literal('client_configuration'),
  document: clientConfigurationDocument,
});

const agentPermissionsV2 = z.strictObject({
  kind: z.literal('agent_permissions'),
  document: AgentPermissionsV2DocumentSchema,
});
const clientConfigurationV2 = z.strictObject({
  kind: z.literal('client_configuration'),
  document: clientConfigurationDocument,
});

export const NamedPolicyV2DocumentSchema = z.discriminatedUnion('kind', [
  agentPermissionsV2,
  clientConfigurationV2,
]);
export type NamedPolicyV2Document = z.infer<typeof NamedPolicyV2DocumentSchema>;

export const NamedPolicyV2DraftDocumentSchema = z.union([
  AgentPermissionsV2DocumentSchema,
  clientConfigurationDocument,
]);

const v1Version = { schema_version: z.literal(NAMED_POLICY_SCHEMA_VERSION) };
const v2Version = { schema_version: z.literal(NAMED_POLICY_V2_SCHEMA_VERSION) };

export const StoredNamedPolicyV1DocumentSchema = z
  .discriminatedUnion('kind', [
    agentPermissionsV1.extend(v1Version),
    clientConfigurationV1.extend(v1Version),
  ])
  .refine(
    ({ document }) => compactJsonByteLength(document) <= MAX_PERMISSION_POLICY_BYTES,
    'Policy too large'
  );

export const StoredNamedPolicyV2DocumentSchema = z.discriminatedUnion('kind', [
  agentPermissionsV2.extend(v2Version),
  clientConfigurationV2.extend(v2Version),
]);

export const StoredNamedPolicyDocumentSchema = z.union([
  StoredNamedPolicyV1DocumentSchema,
  StoredNamedPolicyV2DocumentSchema,
]);
export type StoredNamedPolicyDocument = z.infer<typeof StoredNamedPolicyDocumentSchema>;

const effectiveClientConfigurationV2 = EffectiveNamedClientConfigurationSchema.refine(flags => {
  const values = Object.values(flags);
  return values.length > 0 && values.every(value => value === true);
}, 'Expected at least one true flag and no other values');

export const NamedMemberPermissionPolicyV2Schema = z
  .discriminatedUnion('managed', [
    permissionPolicyEnvelope.extend({ managed: z.literal(false), policy: z.strictObject({}) }),
    permissionPolicyEnvelope.extend({
      ...v2Version,
      managed: z.literal(true),
      policy: z.strictObject({
        agent_permissions: MemberAgentPermissionsV2Schema.optional(),
        client_configuration: effectiveClientConfigurationV2.optional(),
      }),
    }),
  ])
  .refine(
    response => compactJsonByteLength(response) <= MAX_MEMBER_PERMISSION_POLICY_BYTES,
    'Effective policy too large'
  );

// The scanner's token kinds are ambient const enums, unavailable to isolated transpilers.
const OPEN_OBJECT = createScanner('{').scan();
const CLOSE_OBJECT = createScanner('}').scan();
const COLON = createScanner(':').scan();
const EOF = createScanner('').scan();

function hasDuplicateJsonKeys(text: string) {
  const scanner = createScanner(text, true);
  const objects: Set<string>[] = [];
  let previousValue = '';
  for (let token = scanner.scan(); token !== EOF; token = scanner.scan()) {
    if (token === OPEN_OBJECT) {
      objects.push(new Set());
    } else if (token === CLOSE_OBJECT) {
      objects.pop();
    } else if (token === COLON) {
      // JSON.parse has already verified that the preceding token is an object key.
      const keys = objects.at(-1);
      if (keys?.has(previousValue)) return true;
      keys?.add(previousValue);
    }
    previousValue = scanner.getTokenValue();
  }
  return false;
}

const strictPolicyJson = z.string().transform((text, ctx) => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError)) throw error;
    ctx.issues.push({
      code: 'custom',
      message: error instanceof RangeError ? 'JSON document is nested too deeply' : 'Invalid JSON',
      input: undefined,
    });
    return z.NEVER;
  }
  if (hasDuplicateJsonKeys(text)) {
    ctx.issues.push({ code: 'custom', message: 'Duplicate JSON object key', input: undefined });
    return z.NEVER;
  }
  return value;
});

function boundedPolicyJson(maxBytes: number, message: string) {
  return z
    .string()
    .refine(text => text.length <= maxBytes && utf8ByteLength(text) <= maxBytes, message)
    .pipe(strictPolicyJson);
}

const authoredPolicyV2Json = boundedPolicyJson(
  MAX_AUTHORED_POLICY_JSON_BYTES,
  'Authored policy JSON too large'
);

export function parseNamedPolicyV2DocumentJson(
  kind: z.infer<typeof NamedPolicyKindSchema>,
  text: string
) {
  const parsed = authoredPolicyV2Json.safeParse(text);
  return parsed.success
    ? NamedPolicyV2DocumentSchema.safeParse({ kind, document: parsed.data })
    : parsed;
}

const memberPermissionPolicyV2Json = boundedPolicyJson(
  MAX_MEMBER_PERMISSION_POLICY_BYTES,
  'Effective policy body too large'
).pipe(NamedMemberPermissionPolicyV2Schema);

export function parseNamedMemberPermissionPolicyV2Json(text: string) {
  return memberPermissionPolicyV2Json.safeParse(text);
}

export const MAX_NAMED_POLICY_DRAFTS = 20;

const namedPolicyDraftFields = {
  id: z.uuid(),
  name: z.string().min(1).max(80),
  document: NamedPolicyV2DraftDocumentSchema,
  restrictToOrganization: z.boolean().optional(),
};

export const NamedPolicyDraftSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...namedPolicyDraftFields,
    type: z.literal('create'),
    kind: NamedPolicyKindSchema,
  }),
  z.strictObject({
    ...namedPolicyDraftFields,
    type: z.literal('update'),
    expectedPolicyRevision: z.number().int().min(0).optional(),
  }),
]);

export type NamedPolicyDraft = z.infer<typeof NamedPolicyDraftSchema>;
