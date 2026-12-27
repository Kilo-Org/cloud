import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { profileNameSchema } from '@kilocode/cloud-agent-profile';
import type { KFactoryDatabase, KFactoryTransaction } from './database';
import { checkKFactoryIdempotentWrite, runKFactoryIdempotentWrite } from './idempotency';
import { resolveKFactoryActorUserId } from './actor';
import { appendKFactoryJournalEntry } from './journal';
import type { KFactoryProfileStore } from './profile-store';
import {
  configurationProfileBindings,
  configurationProfileManagedItems,
  configurationProfilePublications,
  configurations,
} from './schema';
import { getUniqueViolationConstraint, isUniqueViolation } from '@/lib/db-errors';

export const kfactoryConfigurationProfileInputSchema = z.union([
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
export type KFactoryConfigurationProfileInput = z.infer<
  typeof kfactoryConfigurationProfileInputSchema
>;

export const kfactoryProfileBindingResponseSchema = z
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
export type KFactoryProfileBindingResponse = z.infer<typeof kfactoryProfileBindingResponseSchema>;

export type KFactoryProfileBindingError =
  | 'not_found'
  | 'configuration_already_bound'
  | 'profile_already_bound'
  | 'profile_not_personal'
  | 'profile_personal_only'
  | 'profile_name_conflict'
  | 'profile_limit_reached'
  | 'idempotency_conflict'
  | 'unavailable';

export type BindKFactoryConfigurationProfileResult =
  | { status: 'applied' | 'replayed'; response: KFactoryProfileBindingResponse }
  | { status: 'error'; error: KFactoryProfileBindingError };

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
}): KFactoryProfileBindingResponse {
  return {
    configurationId: input.configurationId,
    profile: { id: input.profileId, name: input.profileName, created: input.created },
    status: 'connected',
    createdAt: input.createdAt.toISOString(),
    updatedAt: input.updatedAt.toISOString(),
  };
}

class StaleBindingConflictError extends Error {}
class BindingAlreadyFinalizedError extends Error {}

async function replaceObservedStaleBindingState(
  tx: KFactoryTransaction,
  input: { configurationId: string; ownerId: string; profileId: string }
): Promise<void> {
  const [locked] = await tx
    .select({ configurationId: configurationProfileBindings.configurationId })
    .from(configurationProfileBindings)
    .where(
      and(
        eq(configurationProfileBindings.configurationId, input.configurationId),
        eq(configurationProfileBindings.ownerId, input.ownerId),
        eq(configurationProfileBindings.profileId, input.profileId),
        eq(configurationProfileBindings.status, 'connected')
      )
    )
    .limit(1)
    .for('update');
  if (!locked) throw new StaleBindingConflictError();

  await tx
    .delete(configurationProfilePublications)
    .where(
      and(
        eq(configurationProfilePublications.configurationId, input.configurationId),
        eq(configurationProfilePublications.ownerId, input.ownerId)
      )
    );
  await tx
    .delete(configurationProfileManagedItems)
    .where(eq(configurationProfileManagedItems.configurationId, input.configurationId));
  await tx
    .delete(configurationProfileBindings)
    .where(
      and(
        eq(configurationProfileBindings.configurationId, input.configurationId),
        eq(configurationProfileBindings.ownerId, input.ownerId),
        eq(configurationProfileBindings.profileId, input.profileId),
        eq(configurationProfileBindings.status, 'connected')
      )
    );
}

async function deletePendingBinding(
  db: KFactoryDatabase,
  input: { configurationId: string; ownerId: string; profileId: string }
): Promise<void> {
  await db
    .delete(configurationProfileBindings)
    .where(
      and(
        eq(configurationProfileBindings.configurationId, input.configurationId),
        eq(configurationProfileBindings.ownerId, input.ownerId),
        eq(configurationProfileBindings.profileId, input.profileId),
        eq(configurationProfileBindings.status, 'pending_create')
      )
    );
}

function bindingInsertError(error: unknown): KFactoryProfileBindingError | null {
  if (!isUniqueViolation(error)) return null;
  const constraint = getUniqueViolationConstraint(error);
  if (constraint === 'factory_configuration_profile_bindings_profile_unique') {
    return 'profile_already_bound';
  }
  return 'configuration_already_bound';
}

async function finalizePendingCreate(input: {
  db: KFactoryDatabase;
  ownerId: string;
  actorUserId: string;
  configuration: ConfigurationForBinding;
  idempotencyKey: string;
  request: unknown;
  profileId: string;
  profileName: string;
}): Promise<BindKFactoryConfigurationProfileResult> {
  try {
    const result = await runKFactoryIdempotentWrite({
      db: input.db,
      ownerId: input.ownerId,
      actorId: input.actorUserId,
      scope: 'configurations.bind_profile',
      key: input.idempotencyKey,
      request: input.request,
      responseSchema: kfactoryProfileBindingResponseSchema,
      storedResponseSchema: kfactoryProfileBindingResponseSchema,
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
        if (!updated) {
          const [current] = await tx
            .select({ status: configurationProfileBindings.status })
            .from(configurationProfileBindings)
            .where(
              and(
                eq(configurationProfileBindings.configurationId, input.configuration.id),
                eq(configurationProfileBindings.ownerId, input.ownerId),
                eq(configurationProfileBindings.profileId, input.profileId)
              )
            )
            .limit(1);
          if (current?.status === 'connected') throw new BindingAlreadyFinalizedError();
          throw new Error('KFactory profile binding is unavailable');
        }

        await appendKFactoryJournalEntry(tx, {
          ownerId: input.ownerId,
          actor: { kind: 'user', userId: input.actorUserId },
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
    if (error instanceof BindingAlreadyFinalizedError) {
      return { status: 'error', error: 'configuration_already_bound' };
    }
    const bindingError = bindingInsertError(error);
    if (bindingError) return { status: 'error', error: bindingError };
    throw error;
  }
}

async function recoverPendingCreate(input: {
  db: KFactoryDatabase;
  store: KFactoryProfileStore;
  ownerId: string;
  actorUserId: string;
  configuration: ConfigurationForBinding;
  idempotencyKey: string;
  request: unknown;
  profileId: string;
  profileName: string;
}): Promise<BindKFactoryConfigurationProfileResult> {
  const lookup = await input.store.lookupPersonalProfile(input.profileId);
  if (lookup.status === 'found') {
    return await finalizePendingCreate({
      db: input.db,
      ownerId: input.ownerId,
      actorUserId: input.actorUserId,
      configuration: input.configuration,
      idempotencyKey: input.idempotencyKey,
      request: input.request,
      profileId: input.profileId,
      profileName: lookup.profile.name,
    });
  }
  if (lookup.status === 'organization') {
    return { status: 'error', error: 'unavailable' };
  }

  const created = await input.store.createPersonalProfile({
    id: input.profileId,
    name: input.profileName,
  });
  if (created.status === 'created') {
    return await finalizePendingCreate({
      db: input.db,
      ownerId: input.ownerId,
      actorUserId: input.actorUserId,
      configuration: input.configuration,
      idempotencyKey: input.idempotencyKey,
      request: input.request,
      profileId: created.profile.id,
      profileName: created.profile.name,
    });
  }

  const relookup = await input.store.lookupPersonalProfile(input.profileId);
  if (relookup.status === 'found') {
    return await finalizePendingCreate({
      db: input.db,
      ownerId: input.ownerId,
      actorUserId: input.actorUserId,
      configuration: input.configuration,
      idempotencyKey: input.idempotencyKey,
      request: input.request,
      profileId: input.profileId,
      profileName: relookup.profile.name,
    });
  }
  await deletePendingBinding(input.db, {
    configurationId: input.configuration.id,
    ownerId: input.ownerId,
    profileId: input.profileId,
  });
  return {
    status: 'error',
    error: created.status === 'name_conflict' ? 'profile_name_conflict' : 'profile_limit_reached',
  };
}

export async function bindKFactoryConfigurationProfile(input: {
  db: KFactoryDatabase;
  store: KFactoryProfileStore;
  ownerId: string;
  actorUserId?: string;
  configurationId: string;
  idempotencyKey: string;
  choice: KFactoryConfigurationProfileInput;
}): Promise<BindKFactoryConfigurationProfileResult> {
  if (input.ownerId.startsWith('org:')) {
    return { status: 'error', error: 'profile_personal_only' };
  }
  const actorUserId = resolveKFactoryActorUserId(input);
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
    actorId: actorUserId,
    scope: 'configurations.bind_profile',
    key: input.idempotencyKey,
    request,
    storedResponseSchema: kfactoryProfileBindingResponseSchema,
  };
  const preflight = await checkKFactoryIdempotentWrite(idempotency);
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

  let staleProfileId: string | null = null;
  if (existingBinding) {
    if (existingBinding.status === 'pending_create') {
      if (
        'create' in input.choice &&
        input.choice.create.name === existingBinding.pendingProfileName
      ) {
        return await recoverPendingCreate({
          db: input.db,
          store: input.store,
          ownerId: input.ownerId,
          actorUserId,
          configuration,
          idempotencyKey: input.idempotencyKey,
          request,
          profileId: existingBinding.profileId,
          profileName: input.choice.create.name,
        });
      }
      return { status: 'error', error: 'configuration_already_bound' };
    }

    const boundLookup = await input.store.lookupPersonalProfile(existingBinding.profileId);
    if (boundLookup.status !== 'missing') {
      return { status: 'error', error: 'configuration_already_bound' };
    }
    staleProfileId = existingBinding.profileId;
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
      const result = await runKFactoryIdempotentWrite({
        ...idempotency,
        responseSchema: kfactoryProfileBindingResponseSchema,
        write: async tx => {
          if (staleProfileId) {
            await replaceObservedStaleBindingState(tx, {
              configurationId: input.configurationId,
              ownerId: input.ownerId,
              profileId: staleProfileId,
            });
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
          if (!binding) throw new Error('KFactory profile binding was not created');

          await appendKFactoryJournalEntry(tx, {
            ownerId: input.ownerId,
            actor: { kind: 'user', userId: actorUserId },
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
      if (error instanceof StaleBindingConflictError) {
        const replay = await checkKFactoryIdempotentWrite(idempotency);
        if (replay.status === 'replayed') return replay;
        if (replay.status === 'conflict') {
          return { status: 'error', error: 'idempotency_conflict' };
        }
        return { status: 'error', error: 'configuration_already_bound' };
      }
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
      if (staleProfileId) {
        await replaceObservedStaleBindingState(tx, {
          configurationId: input.configurationId,
          ownerId: input.ownerId,
          profileId: staleProfileId,
        });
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
    const bindingError =
      error instanceof StaleBindingConflictError
        ? 'configuration_already_bound'
        : bindingInsertError(error);
    if (bindingError === 'configuration_already_bound') {
      const replay = await checkKFactoryIdempotentWrite(idempotency);
      if (replay.status === 'replayed') return replay;
      if (replay.status === 'conflict') {
        return { status: 'error', error: 'idempotency_conflict' };
      }
      const [existing] = await input.db
        .select()
        .from(configurationProfileBindings)
        .where(
          and(
            eq(configurationProfileBindings.configurationId, input.configurationId),
            eq(configurationProfileBindings.ownerId, input.ownerId)
          )
        )
        .limit(1);
      if (
        existing &&
        existing.status === 'pending_create' &&
        existing.pendingProfileName === createChoice.name
      ) {
        return await recoverPendingCreate({
          db: input.db,
          store: input.store,
          ownerId: input.ownerId,
          actorUserId,
          configuration,
          idempotencyKey: input.idempotencyKey,
          request,
          profileId: existing.profileId,
          profileName: createChoice.name,
        });
      }
      return { status: 'error', error: 'configuration_already_bound' };
    }
    if (bindingError) return { status: 'error', error: bindingError };
    throw error;
  }

  return await recoverPendingCreate({
    db: input.db,
    store: input.store,
    ownerId: input.ownerId,
    actorUserId,
    configuration,
    idempotencyKey: input.idempotencyKey,
    request,
    profileId,
    profileName: createChoice.name,
  });
}
