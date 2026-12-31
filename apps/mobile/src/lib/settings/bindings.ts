import { ToolFailure } from '@kilocode/harness-sdk';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { hashKey } from '@tanstack/react-query';
import { Effect } from 'effect';
import { z } from 'zod';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  type LastSelectedModel,
  type ModelPreferenceEntry,
} from '@/lib/hooks/agent-model-preference';
import {
  type NotificationCategoryKey,
  type NotificationPreferences,
} from '@/lib/hooks/agent-push-preference';
import {
  clearLastSelectedPreference,
  saveLastSelectedPreference,
} from '@/lib/hooks/model-preference-sync';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { setDefaultModelForContext } from '@/lib/hooks/use-persisted-agent-model';
import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { confirmSettingChange } from './confirm';
import { type SettingBinding } from './types';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

const notificationPreferencesQueryOptions = () =>
  trpcOptions.user.getNotificationPreferences.queryOptions();

/**
 * The generated tRPC query key for `getNotificationPreferences`, shared with
 * the Notifications screen and live-sync so reads and invalidations target the
 * same cache entry.
 */
export const NOTIFICATION_PREFERENCES_QUERY_KEY = notificationPreferencesQueryOptions().queryKey;

type NotificationPreferencesUpdate = Parameters<
  typeof trpcClient.user.setNotificationPreferences.mutate
>[0];

type CachedNotificationPreferences = NotificationPreferences & Readonly<{ capabilities?: unknown }>;

type CachedModelPreferences = {
  favorites: string[];
  lastSelected: LastSelectedModel | null;
};

/**
 * Persist a model default for one organization context. Agent writes go
 * through the same serialized server preference path as explicit picker picks:
 * the canonical server mutation must succeed before the local fallback cache
 * and cached reads are updated. `clear` clears the server preference, `local`
 * keeps the legacy local-only behaviour for a variant with no model.
 */
export async function writeModelPreference(
  organizationId: string | undefined,
  entry: ModelPreferenceEntry,
  action: 'set' | 'clear' | 'local'
): Promise<void> {
  if (action === 'set') {
    await saveLastSelectedPreference({
      model: entry.model,
      ...(entry.variant ? { variant: entry.variant } : {}),
    });
  } else if (action === 'clear') {
    await clearLastSelectedPreference();
  }
  setDefaultModelForContext(organizationId, entry);
  if (action === 'local') {
    return;
  }
  const input = organizationId === undefined ? undefined : { organizationId };
  const queryKey = trpcOptions.modelPreferences.get.queryKey(input);
  const lastSelected: LastSelectedModel | null =
    action === 'clear'
      ? null
      : { model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) };
  queryClient.setQueryData<CachedModelPreferences>(queryKey, previous =>
    previous === undefined ? previous : { ...previous, lastSelected }
  );
  await queryClient.invalidateQueries({
    queryKey: trpcOptions.modelPreferences.get.queryKey(),
  });
}

/**
 * Write notification preferences through tRPC, then update the shared query
 * cache from the full row the mutation returns. The read-only `capabilities`
 * field is not part of the mutation response, so it is kept from the cached
 * entry. When nothing is cached yet, invalidate so the next read fetches the
 * full row including capabilities.
 */
export async function updateNotificationPreferences(
  patch: NotificationPreferencesUpdate
): Promise<void> {
  // Fence cache publication to the account and write that started this call:
  // the shared query cache outlives sign-out/account switches, and a slower
  // older response must not overwrite a newer preference write.
  const authEpoch = currentAuthEpoch();
  const generationKey = hashKey(NOTIFICATION_PREFERENCES_QUERY_KEY);
  const generation = nextMutationGeneration(generationKey);
  const updated = await trpcClient.user.setNotificationPreferences.mutate(patch);
  if (
    !isCurrentAuthEpoch(authEpoch) ||
    isSignOutActive() ||
    !isLatestMutationGeneration(generationKey, generation)
  ) {
    return;
  }
  const cached = queryClient.getQueryData<CachedNotificationPreferences>(
    NOTIFICATION_PREFERENCES_QUERY_KEY
  );
  if (cached === undefined) {
    await queryClient.invalidateQueries({ queryKey: NOTIFICATION_PREFERENCES_QUERY_KEY });
    return;
  }
  queryClient.setQueryData<CachedNotificationPreferences>(NOTIFICATION_PREFERENCES_QUERY_KEY, {
    ...cached,
    ...updated,
  });
}

/** A missing cache entry is not the user's preference; fetch the server's value. */
export function readNotificationPreferences(): Effect.Effect<NotificationPreferences, ToolFailure> {
  return Effect.tryPromise({
    try: async () => {
      const preferences = await queryClient.query({
        ...notificationPreferencesQueryOptions(),
        staleTime: 'static',
      });
      return preferences;
    },
    catch: error => failure(`Could not read notification preferences: ${String(error)}`),
  });
}

const booleanSchema = z.boolean();
const stringSchema = z.string();
const stringListSchema = z.array(z.string());

const DEFAULT_STRING_MAX_LENGTH = 256;

/** The value as a model reads it back, for a refusal that has to quote it. */
const shown = (value: unknown): string => (value === undefined ? 'nothing' : JSON.stringify(value));

export const failure = (message: string): ToolFailure => new ToolFailure({ cause: message });

export const invalidValue = (name: string, value: unknown, expected: string): ToolFailure =>
  failure(`${shown(value)} is not a valid value for ${name}. Expected ${expected}.`);

export const unknownSetting = (name: string): ToolFailure =>
  failure(`Unknown setting "${name}". Read the settings list and use one of its names.`);

export const changed = (name: string, value: string): string => `${name} set to ${value}`;

/**
 * A boolean setting whose one guarded direction asks the person first.
 *
 * `confirmWhen` is value-triggered: it returns the dialog body for the value
 * that needs the person's ok, and nothing for the value that writes at once. A
 * refused confirmation writes nothing and fails the tool call.
 */
export type BooleanSettingOptions = Readonly<{
  confirmWhen?: (value: boolean) => string | undefined;
}>;

/** A boolean setting over a synchronous module-store writer. */
// eslint-disable-next-line max-params -- the name, its store's read and write, and the value-triggered confirm are the binding's inputs
export function booleanSetting(
  name: string,
  read: () => boolean,
  write: (next: boolean) => void,
  opts?: BooleanSettingOptions
): SettingBinding {
  return {
    read,
    write: value => {
      const parsed = booleanSchema.safeParse(value);
      if (!parsed.success) {
        return Effect.fail(invalidValue(name, value, 'a boolean, true or false'));
      }
      const next = parsed.data;
      const summary = opts?.confirmWhen?.(next);
      if (summary === undefined) {
        write(next);
        return Effect.succeed(changed(name, String(next)));
      }
      return Effect.flatMap(confirmSettingChange(summary), confirmed =>
        confirmed
          ? Effect.sync(() => {
              write(next);
              return changed(name, String(next));
            })
          : Effect.fail(
              failure(`The person did not confirm the change to ${name}. Nothing was changed.`)
            )
      );
    },
  };
}

export type EnumSpec<Option extends string = string> = Readonly<{
  name: string;
  options: readonly Option[];
  read: () => string;
  write: (next: Option) => void;
}>;

/** An enum setting over a synchronous module-store writer. */
export function enumSetting<Option extends string>(spec: EnumSpec<Option>): SettingBinding {
  return {
    read: spec.read,
    write: value => {
      const parsed = stringSchema.safeParse(value);
      if (!parsed.success || !spec.options.includes(parsed.data as Option)) {
        return Effect.fail(invalidValue(spec.name, value, `one of ${spec.options.join(', ')}`));
      }
      spec.write(parsed.data as Option);
      return Effect.succeed(changed(spec.name, parsed.data));
    },
  };
}

/**
 * A string setting's bounds. Every write checks the value against the length
 * cap (and any format predicate) before asking the person or writing, so a
 * malformed value never reaches a confirmation dialog or the store.
 */
export type StringSettingOptions = Readonly<{
  maxLength?: number;
  isValid?: (value: string) => boolean;
  expected?: string;
  confirmWhen?: (value: string) => string | undefined;
}>;

/** A string setting over a module-store writer, sync or server-backed async. */
// eslint-disable-next-line max-params -- the name, its store's read and write, and the bounds/confirm are the binding's inputs
export function stringSetting(
  name: string,
  read: () => string,
  write: (next: string) => void | Promise<void>,
  opts?: StringSettingOptions
): SettingBinding {
  return {
    read,
    write: value => {
      const parsed = stringSchema.safeParse(value);
      if (!parsed.success) {
        return Effect.fail(invalidValue(name, value, 'a string'));
      }
      const next = parsed.data;
      const maxLength = opts?.maxLength ?? DEFAULT_STRING_MAX_LENGTH;
      if (next.length > maxLength || (opts?.isValid !== undefined && !opts.isValid(next))) {
        return Effect.fail(
          invalidValue(name, value, opts?.expected ?? `a string of at most ${maxLength} characters`)
        );
      }
      const summary = opts?.confirmWhen?.(next);
      const commit = (): Effect.Effect<string, ToolFailure> =>
        Effect.suspend(() => {
          try {
            const result = write(next);
            if (result instanceof Promise) {
              return Effect.tryPromise({
                try: async () => {
                  await result;
                  return changed(name, next);
                },
                catch: error => failure(`Could not change ${name}: ${String(error)}`),
              });
            }
            return Effect.succeed(changed(name, next));
          } catch (error) {
            return Effect.fail(failure(`Could not change ${name}: ${String(error)}`));
          }
        });
      if (summary === undefined) {
        return commit();
      }
      return Effect.flatMap(confirmSettingChange(summary), confirmed =>
        confirmed
          ? commit()
          : Effect.fail(
              failure(`The person did not confirm the change to ${name}. Nothing was changed.`)
            )
      );
    },
  };
}

/** A list setting, read and written as an array of strings. */
export function listSetting(
  name: string,
  read: () => string[],
  write: (next: string[]) => Promise<void>
): SettingBinding {
  return {
    read,
    write: value => {
      const parsed = stringListSchema.safeParse(value);
      if (!parsed.success) {
        return Effect.fail(invalidValue(name, value, 'a list of strings'));
      }
      return Effect.tryPromise({
        try: async () => {
          await write(parsed.data);
          return changed(name, JSON.stringify(parsed.data));
        },
        catch: error => failure(`Could not change ${name}: ${String(error)}`),
      });
    },
  };
}

/**
 * A boolean the server owns; the write goes through tRPC and the cache is
 * refreshed. `confirmWhen` works like the one on `booleanSetting`: it returns
 * the dialog body for the guarded value, and nothing asks for the other one.
 */
export function notificationBooleanSetting(
  name: string,
  key: NotificationCategoryKey,
  opts?: BooleanSettingOptions
): SettingBinding {
  return {
    readEffect: () => Effect.map(readNotificationPreferences(), preferences => preferences[key]),
    write: value => {
      const parsed = booleanSchema.safeParse(value);
      if (!parsed.success) {
        return Effect.fail(invalidValue(name, value, 'a boolean, true or false'));
      }
      const next = parsed.data;
      const writeNext = Effect.tryPromise({
        try: async () => {
          await updateNotificationPreferences({ [key]: next });
          return changed(name, String(next));
        },
        catch: error => failure(`Could not change ${name}: ${String(error)}`),
      });
      const summary = opts?.confirmWhen?.(next);
      if (summary === undefined) {
        return writeNext;
      }
      return Effect.flatMap(confirmSettingChange(summary), confirmed =>
        confirmed
          ? writeNext
          : Effect.fail(
              failure(`The person did not confirm the change to ${name}. Nothing was changed.`)
            )
      );
    },
  };
}
