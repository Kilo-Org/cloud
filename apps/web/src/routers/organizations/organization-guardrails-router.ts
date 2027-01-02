import { createHash } from 'node:crypto';
import { hasEnabledConfigurableInputDetector } from '@kilocode/app-shared/organizations';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import {
  ENKRYPT_DETECTOR_IDS,
  EnkryptInputDetectorsSchema,
  EnkryptInputGuardrailSettingsSchema,
  EnkryptOutputDetectorsSchema,
  type OrganizationSettings,
} from '@kilocode/db/schema-types';
import { organization_groups } from '@kilocode/db/schema';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
  enforcedEnkryptInputDetectors,
  storableEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import {
  enkryptInputGuardrailGroupId,
  readStoredEnkryptDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { lockOrganizationGroupPolicy } from '@kilocode/web-shared/lib/organizations/organization-groups';
import { mutateOrganizationSettings } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationAdminMutationProcedure,
  organizationAdminProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { and, asc, eq } from 'drizzle-orm';
import * as z from 'zod';
import { requireGuardrailsOrganization } from '@/lib/organizations/require-guardrails-organization';

/*
 * Output guardrails were removed, but may be re-added in the future. The responses still carry a
 * disabled `output` guardrail, `invalid_saved_output_detectors: false`, and
 * `output_available: false` for released mobile builds that read them. Released builds from
 * before the removal still show the output section: saving with output off works and ignores it,
 * and turning output on is rejected with a message to update the app.
 */
const OrganizationOutputGuardrailConfigSchema = z.object({
  enabled: z.boolean(),
  detectors: EnkryptOutputDetectorsSchema,
});

function disabledOutputGuardrail() {
  return { enabled: false, detectors: createEmptyEnkryptOutputDetectors() };
}

/** `group_id`: the organization group the input guardrail is limited to; null for every member. */
const OrganizationGuardrailsConfigSchema = z.object({
  enabled: z.boolean(),
  group_id: z.uuid().nullable(),
  detectors: EnkryptInputDetectorsSchema,
  output: OrganizationOutputGuardrailConfigSchema,
});

/**
 * Omitting `group_id` preserves the saved value for clients from before groups could be chosen.
 * Older clients may still send `output`. Only its enabled flag is checked, since output
 * guardrails are no longer supported.
 */
const OrganizationGuardrailsUpdateSchema = OrganizationGuardrailsConfigSchema.extend({
  group_id: z.uuid().nullable().optional(),
  output: z.object({ enabled: z.boolean(), detectors: z.unknown() }).optional(),
  expected_version: z.string().length(64).optional(),
});

const STALE_CONFIG_MESSAGE =
  'AI Guardrails changed since you loaded them. Reload the latest settings and try again.';

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const entries: [string, unknown][] = [];
    const sortedKeys = Object.keys(value).sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0
    );
    for (const key of sortedKeys) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) entries.push([key, canonicalize(entry)]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}

function guardrailsVersion(settings: OrganizationSettings): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(settings.enkrypt?.input_guardrail ?? null)))
    .digest('hex');
}

export type OrganizationGuardrailsConfig = z.infer<typeof OrganizationGuardrailsConfigSchema>;

const GuardrailGroupSchema = z.object({ id: z.string(), name: z.string() });

type GuardrailGroup = z.infer<typeof GuardrailGroupSchema>;

/**
 * `invalid_saved_detectors`: the saved input detectors no longer validate, so the gateway rejects
 * every scanned request while the guardrail is enabled. `detectors` then holds the defaults as a
 * starting point for the admin to review and save. `groups` are the organization groups the input
 * guardrail can be limited to. `output`, `output_available`, and `invalid_saved_output_detectors`
 * are constants kept for released mobile builds; see `OrganizationOutputGuardrailConfigSchema`.
 */
const OrganizationGuardrailsResponseSchema = OrganizationGuardrailsConfigSchema.extend({
  groups: z.array(GuardrailGroupSchema),
  version: z.string().length(64),
  output_available: z.literal(false),
  invalid_saved_detectors: z.boolean(),
  invalid_saved_output_detectors: z.boolean(),
});

type DescribedDetector = {
  enabled: boolean;
  action?: string;
  groups?: string[];
  banned_keywords?: string[];
  topic?: string[];
  format?: string;
  rules?: unknown[];
};

function describeDetectors<Id extends string>(
  ids: readonly Id[],
  detectors: Record<Id, DescribedDetector>
): string {
  const summaries = ids.flatMap(id => {
    const detector = detectors[id];
    if (!detector.enabled) return [];
    const details: string[] = [];
    if (detector.action) details.push(detector.action);
    if (detector.groups) details.push(detector.groups.join('/'));
    if (detector.banned_keywords) details.push(`${detector.banned_keywords.length} keywords`);
    if (detector.topic) details.push(`${detector.topic.length} topics`);
    if (detector.format) {
      details.push(
        detector.format === 'rules' ? `${detector.rules?.length ?? 0} rules` : 'policy text'
      );
    }
    return [details.length > 0 ? `${id} (${details.join(', ')})` : id];
  });
  return summaries.join(', ') || 'none';
}

/**
 * Describes a saved configuration for the audit log without keywords, topics, or policy text.
 * Input detectors are described as the gateway enforces them.
 */
export function describeGuardrailsConfig(
  config: OrganizationGuardrailsConfig,
  group: GuardrailGroup | null
): string {
  return [
    `Updated AI guardrails: ${config.enabled ? 'enabled' : 'disabled'}`,
    `applies to: ${group ? `group "${group.name}" (${group.id})` : 'all members'}`,
    `detectors: ${describeDetectors(ENKRYPT_DETECTOR_IDS, enforcedEnkryptInputDetectors(config.detectors))}`,
  ].join('; ');
}

function savedInputGuardrail(organizationId: string, settings: OrganizationSettings) {
  const saved = EnkryptInputGuardrailSettingsSchema.safeParse(settings.enkrypt?.input_guardrail);
  if (!saved.success) {
    return {
      enabled: false,
      group_id: null,
      detectors: createDefaultEnkryptInputDetectors(),
      invalid_saved_detectors: false,
    };
  }
  const stored = readStoredEnkryptDetectors(organizationId, saved.data.detectors);
  return {
    enabled: saved.data.enabled,
    group_id: enkryptInputGuardrailGroupId(settings),
    detectors: stored.status === 'found' ? stored.detectors : createDefaultEnkryptInputDetectors(),
    invalid_saved_detectors: stored.status === 'invalid',
  };
}

async function listGuardrailGroups(organizationId: string): Promise<GuardrailGroup[]> {
  return await db
    .select({ id: organization_groups.id, name: organization_groups.name })
    .from(organization_groups)
    .where(eq(organization_groups.organization_id, organizationId))
    .orderBy(asc(organization_groups.name));
}

/**
 * Holds the group-policy lock so a group cannot be deleted between this check and the save; see
 * `deleteOrganizationGroup`.
 */
async function lockGuardrailGroup(
  tx: DrizzleTransaction,
  organizationId: string,
  groupId: string
): Promise<GuardrailGroup> {
  await lockOrganizationGroupPolicy(tx, organizationId);
  const [group] = await tx
    .select({ id: organization_groups.id, name: organization_groups.name })
    .from(organization_groups)
    .where(
      and(
        eq(organization_groups.organization_id, organizationId),
        eq(organization_groups.id, groupId)
      )
    )
    .limit(1);
  if (!group) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose an existing group.' });
  }
  return group;
}

export const organizationGuardrailsRouter = createTRPCRouter({
  get: organizationAdminProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .output(OrganizationGuardrailsResponseSchema)
    .query(async ({ input }) => {
      const organization = await requireGuardrailsOrganization(input.organizationId);
      return {
        output_available: false as const,
        groups: await listGuardrailGroups(input.organizationId),
        ...savedInputGuardrail(input.organizationId, organization.settings),
        output: disabledOutputGuardrail(),
        version: guardrailsVersion(organization.settings),
        invalid_saved_output_detectors: false,
      };
    }),

  update: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema.extend(OrganizationGuardrailsUpdateSchema.shape))
    .output(OrganizationGuardrailsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const {
        organizationId,
        output: requestedOutput,
        group_id: requestedGroupId,
        expected_version: expectedVersion,
        ...detectorSettings
      } = input;
      const { settings } = await requireGuardrailsOrganization(organizationId);
      const inputGuardrail = {
        ...detectorSettings,
        group_id:
          requestedGroupId !== undefined
            ? requestedGroupId
            : savedInputGuardrail(organizationId, settings).group_id,
      };
      if (requestedOutput?.enabled) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'Output guardrails are no longer supported. Update the Kilo app to the latest version.',
        });
      }
      if (
        inputGuardrail.enabled &&
        !hasEnabledConfigurableInputDetector(inputGuardrail.detectors)
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Turn on at least one input detector.',
        });
      }
      const storedDetectors = storableEnkryptInputDetectors(inputGuardrail.detectors);
      // The response answers with the detectors as saved, as `get` would read them back.
      const config = {
        ...inputGuardrail,
        detectors: EnkryptInputDetectorsSchema.parse(storedDetectors),
        output: disabledOutputGuardrail(),
      };
      let version = guardrailsVersion(settings);
      await db.transaction(async tx => {
        const group = inputGuardrail.group_id
          ? await lockGuardrailGroup(tx, organizationId, inputGuardrail.group_id)
          : null;
        const updatedSettings = await mutateOrganizationSettings(
          organizationId,
          organization => {
            if (
              expectedVersion !== undefined &&
              guardrailsVersion(organization.settings) !== expectedVersion
            ) {
              throw new TRPCError({ code: 'CONFLICT', message: STALE_CONFIG_MESSAGE });
            }
            const { output_guardrail: _removed, ...enkrypt } = organization.settings.enkrypt ?? {};
            return {
              ...organization.settings,
              enkrypt: {
                ...enkrypt,
                input_guardrail: {
                  ...inputGuardrail,
                  detectors: storedDetectors,
                },
              },
            };
          },
          tx
        );
        version = guardrailsVersion(updatedSettings);
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'guardrail.config',
            enabled: config.enabled,
            ...(group === null ? {} : { group: group.name }),
          },
          message: describeGuardrailsConfig(config, group),
          organization_id: organizationId,
          tx,
        });
      });
      return {
        ...config,
        groups: await listGuardrailGroups(organizationId),
        version,
        output_available: false as const,
        invalid_saved_detectors: false,
        invalid_saved_output_detectors: false,
      };
    }),
});
