import 'server-only';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { byoc_connections, type ByocConnection } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import {
  encryptKeyedEnvelope,
  encryptWithPublicKey,
  parseKeyedEnvelope,
} from '@kilocode/encryption';
import type { AwsNetworkSecretStore } from '@kilocode/cloud-agent-profile';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
  awsEc2SetupIntentSchema,
  type AwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';
import { awsEc2ByocConfigurationSchema } from '@kilocode/worker-utils/aws-ec2';
import { AWS_BYOC_ENVELOPE_KEY_ID } from '@kilocode/worker-utils/aws-byoc';
import {
  awsDisconnectSchema,
  awsEnrollmentSchema,
  awsInstructionsSchema,
  awsNetworkSecretDeleteSchema,
  awsNetworkSecretPutSchema,
  awsPublicConfigurationSchema,
  awsSetupValidationSchema,
  awsUpdateInstructionsSchema,
  awsVerificationSchema,
} from '@kilocode/worker-utils/aws-onboarding-api';
import { awsSetupRequest } from '@/lib/cloud-agent-next/aws-setup-client';

const pendingMetadata = z
  .object({
    accountId: z.string().regex(/^\d{12}$/),
    stackName: z.string().regex(/^kilo-[a-f0-9]{32}$/),
    templateVersion: z.number().int().positive(),
  })
  .strict();
const provider = 'aws-ec2' as const;

function ownerCondition(owner: AwsSetupOwner) {
  return and(
    eq(byoc_connections.provider, provider),
    owner.organizationId !== undefined
      ? eq(byoc_connections.organization_id, owner.organizationId)
      : eq(byoc_connections.user_id, owner.userId)
  );
}
async function find(owner: AwsSetupOwner) {
  return db.query.byoc_connections.findFirst({ where: ownerCondition(owner) });
}
function binding(owner: AwsSetupOwner, row: ByocConnection) {
  return { owner, credentialId: row.id, generation: row.build_generation };
}
function unchangedDraft(owner: AwsSetupOwner, row: ByocConnection) {
  return and(
    ownerCondition(owner),
    eq(byoc_connections.id, row.id),
    eq(byoc_connections.build_generation, row.build_generation),
    inArray(byoc_connections.setup_status, ['pending', 'failed'])
  );
}
function changed(): never {
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'AWS setup changed. Reload the page and try again.',
  });
}
function publicKey(): string {
  if (!AGENT_ENV_VARS_PUBLIC_KEY) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'AWS setup is unavailable. Try again later.',
    });
  }
  return AGENT_ENV_VARS_PUBLIC_KEY;
}
function seal(value: unknown, scheme: string, aad: string) {
  const key = publicKey();
  return parseKeyedEnvelope(
    encryptKeyedEnvelope(
      JSON.stringify(value),
      scheme,
      {
        keyId: AWS_BYOC_ENVELOPE_KEY_ID,
        publicKeyPem: Buffer.from(key, 'base64'),
      },
      aad
    ),
    scheme
  );
}

/** Explicit projection: ciphertext, ExternalId and proxy credentials never enter a browser response. */
export function awsStatusFromRow(row: ByocConnection) {
  if (row.provider !== provider) throw new Error('Expected AWS connection');
  if (row.setup_status === 'ready') {
    const metadata = awsPublicConfigurationSchema.parse(row.config);
    const verified = row.runtime.last_verified_at ?? row.setup_completed_at;
    if (typeof verified !== 'string') throw new Error('AWS verification date is missing');
    return {
      state: 'ready' as const,
      ...metadata,
      lastVerifiedAt: new Date(verified).toISOString(),
    };
  }
  return {
    state: 'pending' as const,
    generation: row.build_generation,
    ...pendingMetadata.parse(row.config),
  };
}
export async function getAwsComputeStatus(owner: AwsSetupOwner) {
  const row = await find(owner);
  return row ? awsStatusFromRow(row) : null;
}
export function getAwsComputeEnrollment(owner: AwsSetupOwner) {
  return awsSetupRequest({ action: 'enrollment', owner, provider }, awsEnrollmentSchema);
}

export async function prepareAwsCompute(owner: AwsSetupOwner, accountId: string) {
  let row = await find(owner);
  if (!row) {
    const draft = { owner, credentialId: crypto.randomUUID(), generation: crypto.randomUUID() };
    const intent = await awsSetupRequest(
      { action: 'prepare', ...draft, accountId, provider },
      awsEc2SetupIntentSchema
    );
    const purpose = awsEc2SetupEnvelope(draft);
    const now = new Date().toISOString();
    await db
      .insert(byoc_connections)
      .values({
        id: draft.credentialId,
        provider,
        organization_id: owner.organizationId ?? null,
        user_id: owner.userId ?? null,
        build_generation: draft.generation,
        credentials_encrypted: seal(intent, purpose.scheme, purpose.aad),
        config: {
          accountId: intent.accountId,
          stackName: intent.stackName,
          templateVersion: intent.release.templateVersion,
        },
        setup_status: 'pending',
        setup_started_at: now,
      })
      .onConflictDoNothing();
    // A concurrent request can win the unique owner/provider key. Always use the persisted winner.
    row = await find(owner);
  }
  if (!row) changed();
  const status = awsStatusFromRow(row);
  if (status.state === 'ready') changed();
  if (status.accountId !== accountId) {
    throw new TRPCError({
      code: 'CONFLICT',
      message:
        'AWS setup already uses another account. Discard the draft before changing accounts.',
    });
  }
  return status;
}
export async function getAwsComputeInstructions(owner: AwsSetupOwner) {
  const row = await find(owner);
  if (!row || row.setup_status === 'ready') changed();
  const instructions = await awsSetupRequest(
    {
      action: 'instructions',
      ...binding(owner, row),
      envelope: row.credentials_encrypted,
      provider,
    },
    awsInstructionsSchema
  );
  const current = await find(owner);
  if (
    !current ||
    current.id !== row.id ||
    current.build_generation !== row.build_generation ||
    current.setup_status === 'ready'
  )
    changed();
  return instructions;
}
/**
 * Checks a ready connection, or polls a draft until its stack completes. A draft needs no role
 * ARN: the Worker derives it from the setup. A ready connection uses its saved role.
 */
export async function validateAwsCompute(owner: AwsSetupOwner) {
  const row = await find(owner);
  if (!row) changed();
  const input = { ...binding(owner, row), envelope: row.credentials_encrypted, provider };
  const now = () => new Date().toISOString();
  if (row.setup_status === 'ready') {
    const config = awsPublicConfigurationSchema.parse(row.config);
    const verification = await awsSetupRequest(
      {
        action: 'revalidate',
        ...input,
        roleArn: config.roleArn,
        expectedEgressIp: config.egressIp,
      },
      awsVerificationSchema
    );
    const nextConfig = awsPublicConfigurationSchema.parse({
      ...config,
      egressIp: verification.egressIp,
      ...(verification.egressAllocationId !== undefined
        ? { egressAllocationId: verification.egressAllocationId }
        : {}),
      ...(verification.templateVersion !== undefined
        ? { templateVersion: verification.templateVersion }
        : {}),
      ...(verification.hostAmiId !== undefined ? { hostAmiId: verification.hostAmiId } : {}),
      ...(verification.proxyAmiId !== undefined ? { proxyAmiId: verification.proxyAmiId } : {}),
      ...(verification.stackStatus !== undefined ? { stackStatus: verification.stackStatus } : {}),
      ...(verification.lastUpdatedTime !== undefined
        ? { lastUpdatedTime: verification.lastUpdatedTime }
        : {}),
      ...(verification.tierSupport !== undefined ? { tierSupport: verification.tierSupport } : {}),
      ...(verification.proxy !== undefined ? { proxy: verification.proxy } : {}),
      ...(verification.updateAvailable !== undefined
        ? { updateAvailable: verification.updateAvailable }
        : {}),
      ...(verification.latestTemplateVersion !== undefined
        ? { latestTemplateVersion: verification.latestTemplateVersion }
        : {}),
    });
    const updated = await db
      .update(byoc_connections)
      .set({
        config: nextConfig,
        runtime: sql`${byoc_connections.runtime} || ${JSON.stringify({ last_verified_at: now() })}::jsonb`,
      })
      .where(
        and(
          ownerCondition(owner),
          eq(byoc_connections.id, row.id),
          eq(byoc_connections.build_generation, row.build_generation),
          eq(byoc_connections.setup_status, 'ready')
        )
      )
      .returning();
    if (!updated[0]) changed();
    return awsStatusFromRow(updated[0]);
  }
  const result = await awsSetupRequest({ action: 'validate', ...input }, awsSetupValidationSchema);
  if (result.state === 'waiting') return { state: 'waiting' as const, reason: result.reason };
  const configuration = awsEc2ByocConfigurationSchema.parse(result.configuration);
  const purpose = awsEc2ConfigurationEnvelope(owner, row.id);
  const verifiedAt = now();
  const updated = await db
    .update(byoc_connections)
    .set({
      credentials_encrypted: seal(configuration, purpose.scheme, purpose.aad),
      config: {
        accountId: configuration.roleArn.split(':')[4],
        roleArn: configuration.roleArn,
        stackId: configuration.stackId,
        region: configuration.region,
        templateVersion: configuration.templateVersion,
        egressIp: result.egressIp,
        hostAmiId: configuration.imageId,
        ...(configuration.egressAllocationId
          ? { egressAllocationId: configuration.egressAllocationId }
          : {}),
      },
      setup_status: 'ready',
      setup_completed_at: verifiedAt,
      setup_error: null,
      runtime: { last_verified_at: verifiedAt },
    })
    .where(unchangedDraft(owner, row))
    .returning();
  if (!updated[0]) changed();
  return awsStatusFromRow(updated[0]);
}

/** Loads live Change Set update instructions for a connected AWS stack. */
export async function getAwsComputeUpdateInstructions(owner: AwsSetupOwner) {
  const row = await find(owner);
  if (!row || row.setup_status !== 'ready') changed();
  const config = awsPublicConfigurationSchema.parse(row.config);
  return awsSetupRequest(
    {
      action: 'update_instructions',
      ...binding(owner, row),
      envelope: row.credentials_encrypted,
      roleArn: config.roleArn,
      provider,
    },
    awsUpdateInstructionsSchema
  );
}

/**
 * Disconnects a ready AWS compute connection: revokes proxy Durable Object authority and removes
 * the Kilo connection record. Customer AWS resources and retained Elastic IPs are untouched.
 */
export async function disconnectAwsCompute(owner: AwsSetupOwner) {
  const row = await find(owner);
  if (!row || row.setup_status !== 'ready') changed();
  const config = awsPublicConfigurationSchema.parse(row.config);
  await awsSetupRequest(
    {
      action: 'disconnect',
      ...binding(owner, row),
      envelope: row.credentials_encrypted,
      roleArn: config.roleArn,
      provider,
    },
    awsDisconnectSchema
  );
  const removed = await db
    .delete(byoc_connections)
    .where(
      and(
        ownerCondition(owner),
        eq(byoc_connections.id, row.id),
        eq(byoc_connections.build_generation, row.build_generation),
        eq(byoc_connections.setup_status, 'ready')
      )
    )
    .returning({ id: byoc_connections.id });
  if (!removed[0]) changed();
  return { disconnected: true };
}

/** This removes only an unfinished local draft. It never deletes customer AWS resources. */
export async function discardAwsComputeDraft(owner: AwsSetupOwner, generation: string) {
  const removed = await db
    .delete(byoc_connections)
    .where(
      and(
        ownerCondition(owner),
        eq(byoc_connections.build_generation, generation),
        inArray(byoc_connections.setup_status, ['pending', 'failed'])
      )
    )
    .returning({ id: byoc_connections.id });
  if (!removed[0]) changed();
  return { discarded: true };
}

/**
 * The owner's stack SSM, as the store of its EC2 environments' network secrets. The connection
 * loads on first use, so a save that writes no EC2 secret never reads it.
 */
export function awsNetworkSecretStore(owner: AwsSetupOwner): AwsNetworkSecretStore {
  let connection: ReturnType<typeof load> | undefined;
  async function load() {
    const row = await find(owner);
    if (!row || row.setup_status !== 'ready')
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Connect AWS compute before you save network secrets for it.',
      });
    const { roleArn } = awsPublicConfigurationSchema.parse(row.config);
    return { ...binding(owner, row), envelope: row.credentials_encrypted, roleArn, provider };
  }
  const ready = () => (connection ??= load());
  return {
    async put(value, previous) {
      const sealed = encryptWithPublicKey(value, Buffer.from(publicKey(), 'base64'));
      return awsSetupRequest(
        {
          action: 'put_secret',
          ...(await ready()),
          ...(previous ? { previous } : {}),
          value: sealed,
        },
        awsNetworkSecretPutSchema
      );
    },
    async remove(parameters) {
      for (let start = 0; start < parameters.length; start += 40)
        await awsSetupRequest(
          {
            action: 'delete_secrets',
            ...(await ready()),
            parameters: parameters.slice(start, start + 40),
          },
          awsNetworkSecretDeleteSchema
        );
    },
  };
}
