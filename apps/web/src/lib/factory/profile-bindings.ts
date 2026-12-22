import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { profileNameSchema } from '@kilocode/cloud-agent-profile';
import type { FactoryDatabase, FactoryTransaction } from './database';
import { checkFactoryIdempotentWrite, runFactoryIdempotentWrite } from './idempotency';
import { appendFactoryJournalEntry } from './journal';
import type { FactoryProfileStore } from './profile-store';
import {
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurations,
} from './schema';
import { getUniqueViolationConstraint, isUniqueViolation } from '@/lib/db-errors';

export const factoryConfigurationProfileInputSchema = z.union([
  z
    .object({
      create: z.object({ name: profileNameSchema }).strict(),
    })
    .strict(),
  z
    .object({
      connect: z.object({ profileId: z.uuid() }).strict(),
    })
    .strict(),
]);
export type FactoryConfigurationProfileInput = z.infer<
  typeof factoryConfigurationProfileInputSchema
>;

export const factoryProfileBindingResponseSchema = z
  .object({
    configurationId: z.uuid(),
    profile: z
      .object({
        id: z.uuid(),
        name: z.string().min(1).max(100),
        created: z.boolean(),
      })
      .strict(),
    status: z.literal('connected'),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type FactoryProfileBindingResponse = z.infer<typeof factoryProfileBindingResponseSchema>;

export type FactoryProfileBindingError =
  | 'not_found'
  | 'configuration_already_bound'
  | 'profile_already_bound'
  | 'profile_not_personal'
  | 'profile_name_conflict'
  | 'profile_limit_reached'
  | 'idempotency_conflict'
  | 'unavailable';

export type BindFactoryConfigurationProfileResult =
  | { status: 'applied' | 'replayed'; response: FactoryProfileBindingResponse }
  | { status: 'error'; error: FactoryProfileBindingError };

type ConfigurationForBinding = {
  id: string;
  version: number;
  currentRevisionId: string;
};

function toBindingResponse(input: {
  configurationId: string;
  profileId: string;
  profileName: string;
  created: boolean;
  createdAt: Date;
  updatedAt: Date;
}): FactoryProfileBindingResponse {
  return {
    configurationId: input.configurationId,
    profile: { id: input.profileId, name: input.profileName, created: input.created },
    status: 'connected',
    createdAt: input.createdAt.toISOString(),
    updatedAt: input.updatedAt.toISOString(),
  };
}

async function removeBindingState(tx: FactoryTransaction, configurationId: string): Promise<void> {
  await tx
    .delete(configurationProfilePublications)
    .where(eq(configurationProfilePublications.configurationId, configurationId));
  await tx
    .delete(configurationProfileManagedItems)
    .where(eq(configurationProfileManagedItems.configurationId, configurationId));
  await tx
    .delete(configurationProfileBindings)
    .where(eq(configurationProfileBindings.configurationId, configurationId));
}

function bindingInsertError(error: unknown): FactoryProfileBindingError | null {
  if (!isUniqueViolation(error)) return null;
  const constraint = getUniqueViolationConstraint(error);
  if (constraint === 'factory_configuration_profile_bindings_profile_unique') {
    return 'profile_already_bound';
  }
  return 'configuration_already_bound';
}

async function finalizePendingCreate(input: {
  db: FactoryDatabase;
  ownerId: string;
  configuration: ConfigurationForBinding;
  idempotencyKey: string;
  request: unknown;
  profileId: string;
  profileName: string;
}): Promise<BindFactoryConfigurationProfileResult> {
  try {
    const result = await runFactoryIdempotentWrite({
      db: input.db,
      ownerId: input.ownerId,
      scope: 'configurations.bind_profile',
      key: input.idempotencyKey,
      request: input.request,
      responseSchema: factoryProfileBindingResponseSchema,
      storedResponseSchema: factoryProfileBindingResponseSchema,
      write: async tx => {
        const [updated] = await tx
          .update(configurationProfileBindings)
          .set({ status: 'connected', pendingProfileName: null, updatedAt: new Date() })
          .where(
            and(
              eq(configurationProfileBindings.configurationId, input.configuration.id),
              eq(configurationProfileBindings.ownerId, input.ownerId),
              eq(configurationProfileBindings.profileId, input.profileId),
              eq(configurationProfileBindings.status, 'pending_create')
            )
          )
          .returning({
            createdAt: configurationProfileBindings.createdAt,
            updatedAt: configurationProfileBindings.updatedAt,
          });
        if (!updated) throw new Error('Factory profile binding is unavailable');

        await appendFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: input.ownerId },
          action: 'create_configuration_profile',
          target: `configuration:${input.configuration.id}`,
          outcome: 'accepted',
          configurationId: input.configuration.id,
          revisionId: input.configuration.currentRevisionId,
          version: input.configuration.version,
        });
        return toBindingResponse({
          configurationId: input.configuration.id,
          profileId: input.profileId,
          profileName: input.profileName,
          created: true,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
        });
      },
    });
    return result.status === 'conflict'
      ? { status: 'error', error: 'idempotency_conflict' }
      : result;
  } catch (error) {
    const bindingError = bindingInsertError(error);
    if (bindingError) return { status: 'error', error: bindingError };
    throw error;
  }
}

async function ensureStaleBindingReplaced(
  tx: FactoryTransaction,
  configurationId: string
): Promise<void> {
  await removeBindingState(tx, configurationId);
}

export async function bindFactoryConfigurationProfile(input: {
  db: FactoryDatabase;
  store: FactoryProfileStore;
  ownerId: string;
  configurationId: string;
  idempotencyKey: string;
  choice: FactoryConfigurationProfileInput;
}): Promise<BindFactoryConfigurationProfileResult> {
  const request =
    'create' in input.choice
      ? {
          configurationId: input.configurationId,
          mode: 'create' as const,
          name: input.choice.create.name,
        }
      : {
          configurationId: input.configurationId,
          mode: 'connect' as const,
          profileId: input.choice.connect.profileId,
        };
  const idempotency = {
    db: input.db,
    ownerId: input.ownerId,
    scope: 'configurations.bind_profile',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: factoryProfileBindingResponseSchema,
  };
  const preflight = await checkFactoryIdempotentWrite(idempotency);
  if (preflight.status === 'replayed') return preflight;
  if (preflight.status === 'conflict') return { status: 'error', error: 'idempotency_conflict' };

  const [configuration] = await input.db
    .select({
      id: configurations.id,
      version: configurations.version,
      currentRevisionId: configurations.currentRevisionId,
    })
    .from(configurations)
    .where(
      and(eq(configurations.id, input.configurationId), eq(configurations.ownerId, input.ownerId))
    )
    .limit(1);
  if (!configuration) return { status: 'error', error: 'not_found' };

  const [existingBinding] = await input.db
    .select()
    .from(configurationProfileBindings)
    .where(
      and(
        eq(configurationProfileBindings.configurationId, input.configurationId),
        eq(configurationProfileBindings.ownerId, input.ownerId)
      )
    )
    .limit(1);

  let replaceStaleBinding = false;
  if (existingBinding) {
    if (existingBinding.status === 'pending_create') {
      if (
        'create' in input.choice &&
        input.choice.create.name === existingBinding.pendingProfileName
      ) {
        const lookup = await input.store.lookupPersonalProfile(existingBinding.profileId);
        if (lookup.status === 'found') {
          return await finalizePendingCreate({
            db: input.db,
            ownerId: input.ownerId,
            configuration,
            idempotencyKey: input.idempotencyKey,
            request,
            profileId: existingBinding.profileId,
            profileName: lookup.profile.name,
          });
        }
        if (lookup.status === 'organization') {
          return { status: 'error', error: 'unavailable' };
        }
        const created = await input.store.createPersonalProfile({
          id: existingBinding.profileId,
          name: input.choice.create.name,
        });
        if (created.status === 'name_conflict') {
          await input.db
            .delete(configurationProfileBindings)
            .where(
              and(
                eq(configurationProfileBindings.configurationId, input.configurationId),
                eq(configurationProfileBindings.profileId, existingBinding.profileId),
                eq(configurationProfileBindings.status, 'pending_create')
              )
            );
          return { status: 'error', error: 'profile_name_conflict' };
        }
        if (created.status === 'limit_reached') {
          await input.db
            .delete(configurationProfileBindings)
            .where(
              and(
                eq(configurationProfileBindings.configurationId, input.configurationId),
                eq(configurationProfileBindings.profileId, existingBinding.profileId),
                eq(configurationProfileBindings.status, 'pending_create')
              )
            );
          return { status: 'error', error: 'profile_limit_reached' };
        }
        return await finalizePendingCreate({
          db: input.db,
          ownerId: input.ownerId,
          configuration,
          idempotencyKey: input.idempotencyKey,
          request,
          profileId: created.profile.id,
          profileName: created.profile.name,
        });
      }
      return { status: 'error', error: 'configuration_already_bound' };
    }

    const boundLookup = await input.store.lookupPersonalProfile(existingBinding.profileId);
    if (boundLookup.status !== 'missing') {
      return { status: 'error', error: 'configuration_already_bound' };
    }
    replaceStaleBinding = true;
  }

  if ('connect' in input.choice) {
    const targetProfileId = input.choice.connect.profileId;
    const lookup = await input.store.lookupPersonalProfile(targetProfileId);
    if (lookup.status === 'missing') return { status: 'error', error: 'not_found' };
    if (lookup.status === 'organization') {
      return { status: 'error', error: 'profile_not_personal' };
    }

    const [otherBinding] = await input.db
      .select({ configurationId: configurationProfileBindings.configurationId })
      .from(configurationProfileBindings)
      .where(eq(configurationProfileBindings.profileId, targetProfileId))
      .limit(1);
    if (otherBinding && otherBinding.configurationId !== input.configurationId) {
      return { status: 'error', error: 'profile_already_bound' };
    }

    try {
      const result = await runFactoryIdempotentWrite({
        ...idempotency,
        responseSchema: factoryProfileBindingResponseSchema,
        write: async tx => {
          if (replaceStaleBinding) {
            await ensureStaleBindingReplaced(tx, input.configurationId);
          }
          const [binding] = await tx
            .insert(configurationProfileBindings)
            .values({
              configurationId: input.configurationId,
              ownerId: input.ownerId,
              profileId: targetProfileId,
              status: 'connected',
              pendingProfileName: null,
            })
            .returning({
              createdAt: configurationProfileBindings.createdAt,
              updatedAt: configurationProfileBindings.updatedAt,
            });
          if (!binding) throw new Error('Factory profile binding was not created');

          await appendFactoryJournalEntry(tx, {
            ownerId: input.ownerId,
            actor: { kind: 'user', userId: input.ownerId },
            action: 'connect_configuration_profile',
            target: `configuration:${input.configurationId}`,
            outcome: 'accepted',
            configurationId: input.configurationId,
            revisionId: configuration.currentRevisionId,
            version: configuration.version,
          });
          return toBindingResponse({
            configurationId: input.configurationId,
            profileId: lookup.profile.id,
            profileName: lookup.profile.name,
            created: false,
            createdAt: binding.createdAt,
            updatedAt: binding.updatedAt,
          });
        },
      });
      return result.status === 'conflict'
        ? { status: 'error', error: 'idempotency_conflict' }
        : result;
    } catch (error) {
      const bindingError = bindingInsertError(error);
      if (bindingError) return { status: 'error', error: bindingError };
      throw error;
    }
  }

  const createChoice = input.choice.create;
  const existingByName = await input.store.findPersonalProfileByName(createChoice.name);
  if (existingByName) return { status: 'error', error: 'profile_name_conflict' };

  const profileId = randomUUID();
  try {
    await input.db.transaction(async tx => {
      if (replaceStaleBinding) {
        await ensureStaleBindingReplaced(tx, input.configurationId);
      }
      await tx.insert(configurationProfileBindings).values({
        configurationId: input.configurationId,
        ownerId: input.ownerId,
        profileId,
        status: 'pending_create',
        pendingProfileName: createChoice.name,
      });
    });
  } catch (error) {
    const bindingError = bindingInsertError(error);
    if (bindingError) return { status: 'error', error: bindingError };
    throw error;
  }

  const created = await input.store.createPersonalProfile({
    id: profileId,
    name: createChoice.name,
  });
  if (created.status === 'name_conflict') {
    await input.db
      .delete(configurationProfileBindings)
      .where(
        and(
          eq(configurationProfileBindings.configurationId, input.configurationId),
          eq(configurationProfileBindings.profileId, profileId),
          eq(configurationProfileBindings.status, 'pending_create')
        )
      );
    return { status: 'error', error: 'profile_name_conflict' };
  }
  if (created.status === 'limit_reached') {
    await input.db
      .delete(configurationProfileBindings)
      .where(
        and(
          eq(configurationProfileBindings.configurationId, input.configurationId),
          eq(configurationProfileBindings.profileId, profileId),
          eq(configurationProfileBindings.status, 'pending_create')
        )
      );
    return { status: 'error', error: 'profile_limit_reached' };
  }

  return await finalizePendingCreate({
    db: input.db,
    ownerId: input.ownerId,
    configuration,
    idempotencyKey: input.idempotencyKey,
    request,
    profileId: created.profile.id,
    profileName: created.profile.name,
  });
}
