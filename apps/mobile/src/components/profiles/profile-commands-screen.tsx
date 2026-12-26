import { type Href, usePreventRemove, useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  clearSavedCommandsDraft,
  useProfileCommandsDraft,
} from '@/components/profiles/profile-commands-draft';
import {
  addCommand,
  MAX_SETUP_COMMANDS,
  moveCommand,
  nonBlankCommands,
  removeCommand,
  replaceCommand,
  sameCommands,
} from '@/components/profiles/profile-commands-model';
import { CommandsSkeleton } from '@/components/profiles/profile-commands-skeleton';
import { ProfileCommandRow } from '@/components/profiles/profile-command-row';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Plus, Terminal } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { useAgentProfileCommands } from '@/lib/hooks/use-agent-profiles';
import { useOrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useProfileCommandsSave } from '@/lib/hooks/use-profile-commands-save';
import { clearFormDraft } from '@/lib/form-draft';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

type CommandRow = Readonly<{ sequence: number; command: string }>;

/** Stable empty fallback so the derived list is not a new array each render. */
const NO_COMMAND_ROWS: readonly CommandRow[] = [];

type ProfileCommandsScreenProps = Readonly<{
  profileId: string;
  organizationId?: string;
  /**
   * The Profiles list of the stack that mounted this screen: the screen's own
   * "no history" destination, since both the Profile tab and the app-level
   * Manage Profiles stack render it.
   */
  backFallback: Href;
}>;

export function ProfileCommandsScreen(props: ProfileCommandsScreenProps) {
  // Every piece of state below belongs to one profile in one organization.
  // Keying the body remounts the save queue, leave guard and uncontrolled
  // inputs whenever the route's scope changes instead of carrying them over.
  const key = `${props.organizationId ?? 'personal'}:${props.profileId}`;
  return <ProfileCommandsScreenContent {...props} key={key} />;
}

function ProfileCommandsScreenContent({
  profileId,
  organizationId,
  backFallback,
}: ProfileCommandsScreenProps) {
  const { t } = useTranslation();
  const router = useRouter();
  // A cold link can render this route with nothing beneath it: Back then lands
  // on the mounting stack's Profiles list instead of unwinding the stack.
  const leaveScreen = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.dismissTo(backFallback);
  }, [router, backFallback]);
  const commandsQuery = useAgentProfileCommands(profileId, organizationId);
  const committedConnectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({
    error: commandsQuery.error,
    connectivity: committedConnectivity,
  });
  const permission = useOrganizationProfilePermission(organizationId);
  const canManage = permission === 'allowed';

  const serverRows: readonly CommandRow[] = commandsQuery.data ?? NO_COMMAND_ROWS;
  const serverCommands = useMemo(() => serverRows.map(row => row.command), [serverRows]);

  // The screen owns one draft record per profile scope: the rendered list, the
  // persisted baseline, the last server snapshot and the field generation.
  // The record itself is stored as a draft (`lib/form-draft`), so the rows a
  // remount would otherwise drop come back with the text typed into them.
  const draftScope = `profiles:commands:${organizationId ?? 'personal'}:${profileId}`;
  const {
    draft,
    current: currentDraft,
    update: updateDraft,
    setBaseline,
  } = useProfileCommandsDraft(draftScope, serverCommands);
  const commands = draft.commands;
  const generation = draft.generation;
  const { save, isSaving } = useProfileCommandsSave({
    profileId,
    organizationId,
    getBaseline: () => currentDraft().baseline,
    setBaseline,
  });
  const saveRef = useRef(save);
  saveRef.current = save;
  const leavingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Latched once the newest list is persisted, so the replay of the blocked
  // navigation action is not intercepted again.
  const [leaveAllowed, setLeaveAllowed] = useState(false);
  // The rendered list reseeds from the server only while it is clean relative
  // to the persisted baseline, and never while a write is in flight. A server
  // snapshot is compared by value, so an equal-content refetch leaves the
  // draft and baseline untouched. Unsaved edits are never replaced.
  useEffect(() => {
    if (commandsQuery.data === undefined || isSaving) {
      return;
    }
    if (sameCommands(currentDraft().server, serverCommands)) {
      return;
    }
    updateDraft(existing => {
      if (sameCommands(existing.server, serverCommands)) {
        return existing;
      }
      const clean = sameCommands(nonBlankCommands(existing.commands), existing.baseline);
      if (!clean) {
        return { ...existing, server: [...serverCommands] };
      }
      return {
        ...existing,
        commands: [...serverCommands],
        baseline: [...serverCommands],
        server: [...serverCommands],
        generation: existing.generation + 1,
      };
    });
  }, [commandsQuery.data, isSaving, serverCommands, currentDraft, updateDraft]);

  // Row callbacks read the newest draft record and save function through
  // refs, so their identities stay stable and memoized rows only reconcile
  // when their own props change.
  const change = useCallback(
    (index: number, value: string) => {
      updateDraft(current => {
        const next = replaceCommand(current.commands, index, value);
        return sameCommands(next, current.commands) ? current : { ...current, commands: next };
      });
    },
    [updateDraft]
  );

  const commit = useCallback(
    (index: number) => {
      const current = currentDraft();
      const value = current.commands[index]?.trim() ?? '';
      if (value.length === 0) {
        // A blank draft row is not a command: leave it local until it has text.
        return;
      }
      if (sameCommands(nonBlankCommands(current.commands), current.baseline)) {
        return;
      }
      void saveRef.current(current.commands);
    },
    [currentDraft]
  );

  const move = useCallback(
    (index: number, delta: number) => {
      const current = currentDraft();
      const next = moveCommand(current.commands, index, delta);
      if (sameCommands(next, current.commands)) {
        return;
      }
      updateDraft(record => ({ ...record, commands: next, generation: record.generation + 1 }));
      void saveRef.current(next);
    },
    [currentDraft, updateDraft]
  );

  const remove = useCallback(
    (index: number) => {
      const current = currentDraft();
      const next = removeCommand(current.commands, index);
      if (next.length === current.commands.length) {
        return;
      }
      updateDraft(record => ({ ...record, commands: next, generation: record.generation + 1 }));
      void saveRef.current(next);
    },
    [currentDraft, updateDraft]
  );

  const add = useCallback(() => {
    updateDraft(record => ({
      ...record,
      commands: addCommand(record.commands),
      generation: record.generation + 1,
    }));
  }, [updateDraft]);

  /**
   * The screen has no save control, so every leave — the header arrow, the
   * Android back button and the back gesture — persists the focused edit
   * before the screen goes. Each pass re-reads the rendered list, so an edit
   * made during a write is saved by the same attempt; the replay of the
   * blocked navigation action then leaves. A failed save stays on the screen.
   */
  const leave = async (repeat: () => void) => {
    if (leavingRef.current) {
      return;
    }
    leavingRef.current = true;
    for (;;) {
      const list = currentDraft().commands;
      const requested = nonBlankCommands(list);
      // eslint-disable-next-line no-await-in-loop -- each pass persists the newest list before the next check
      const saved = await save(list);
      if (!mountedRef.current) {
        // A save that settles after unmount still made the stored list server
        // truth, so drop that draft unless a newer one replaced it.
        clearSavedCommandsDraft(draftScope, saved, requested);
        return;
      }
      if (!saved) {
        leavingRef.current = false;
        return;
      }
      if (sameCommands(nonBlankCommands(currentDraft().commands), currentDraft().baseline)) {
        // The list is server truth now, so the draft's job is done: the next
        // mount seeds from the refetched list instead of replaying it.
        clearFormDraft(draftScope);
        setLeaveAllowed(true);
        repeat();
        return;
      }
    }
  };

  /**
   * One guard covers the header arrow, the hardware back button and the back
   * gesture, because all of them remove this route. A focused, unblurred field
   * is already in `commands`, so a typed draft counts as unsaved work before
   * any blur commit; a write in flight keeps the guard on so a second back
   * waits for it instead of leaving behind an unreported failure.
   */
  const unsavedCommands = !sameCommands(nonBlankCommands(commands), draft.baseline);
  usePreventRemove(!leaveAllowed && (unsavedCommands || isSaving), ({ repeat }) => {
    void leave(repeat);
  });

  let content: ReactNode = null;
  if (commandsQuery.isPending) {
    content = <CommandsSkeleton />;
  } else if (commands.length === 0) {
    content = (
      <EmptyState
        icon={Terminal}
        title={t('profiles.commandsEmpty')}
        description={null}
        placement="top"
        action={
          <ProfileManageSlot permission={permission}>
            <StateAction label={t('profiles.addCommand')} icon={Plus} onPress={add} />
          </ProfileManageSlot>
        }
      />
    );
  } else {
    content = (
      <View className="gap-3">
        <RowGroup>
          {commands.map((command, index) => (
            <ProfileCommandRow
              key={`${generation}-${index}`}
              command={command}
              index={index}
              count={commands.length}
              canManage={canManage}
              onChange={change}
              onCommit={commit}
              onMove={move}
              onRemove={remove}
            />
          ))}
        </RowGroup>
        <ProfileManageSlot permission={permission}>
          {commands.length >= MAX_SETUP_COMMANDS ? (
            <AccessibleStatus
              message={t('profiles.commandLimitReached', { max: MAX_SETUP_COMMANDS })}
              tone="warn"
              className="text-sm"
            />
          ) : null}
          <Button onPress={add} disabled={commands.length >= MAX_SETUP_COMMANDS}>
            <Text>{t('profiles.addCommand')}</Text>
          </Button>
        </ProfileManageSlot>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ProfileSectionHeader
        profileId={profileId}
        organizationId={organizationId}
        title={t('profiles.commandsTitle')}
        backFallback={backFallback}
        onBack={leaveScreen}
      />
      {commandsQuery.isError ? (
        // The read owns the surface, so it centres in the band the header and
        // the bottom band leave instead of scrolling as a banner.
        <QueryError
          variant={readError.variant}
          placement="center"
          title={readError.titleKey ? t(readError.titleKey) : undefined}
          message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
          onRetry={readError.showRetry ? () => void commandsQuery.refetch() : undefined}
          isRetrying={commandsQuery.isRefetching}
        />
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
        >
          {content}
        </TabScreenScrollView>
      )}
    </View>
  );
}
