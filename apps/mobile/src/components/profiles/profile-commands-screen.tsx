import { type Href, usePreventRemove, useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { readCommandsDraft, useCommandsDraft } from '@/components/profiles/profile-commands-draft';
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

  // The screen owns the ordered list — `setCommands` replaces the whole list,
  // so a move/delete/edit works on a local copy. The canonical draft record
  // owns the rows, their stable row ids, the last reconciled or persisted
  // baseline and the last observed server snapshot, so edits, the save queue,
  // reconciliation and remount seeding all read and write one place.
  const draftScope = `profiles:commands:${organizationId ?? 'personal'}:${profileId}`;
  const serverList = commandsQuery.data === undefined ? null : serverCommands;
  const { save, isSaving } = useProfileCommandsSave({
    profileId,
    organizationId,
    draftScope,
  });
  const [draft, updateDraft] = useCommandsDraft(
    draftScope,
    serverList,
    commandsQuery.dataUpdatedAt
  );
  const commands = draft.commands;
  // The list the screen renders right now. Handlers read the canonical record
  // rather than a render-captured baseline, because a field edit may not have
  // re-rendered yet and the save queue shares that same record.
  const draftRef = useRef(draft);
  draftRef.current = draft;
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

  // Row callbacks read stores through refs, so their identities stay stable
  // and memoized rows only reconcile when their own props change.
  const change = useCallback(
    (index: number, value: string) => {
      updateDraft(current => ({
        ...current,
        commands: replaceCommand(current.commands, index, value),
      }));
    },
    [updateDraft]
  );

  const commit = useCallback(
    (index: number) => {
      const current = readCommandsDraft(draftScope, draftRef.current);
      const value = current.commands[index]?.trim() ?? '';
      if (value.length === 0) {
        // A blank draft row is not a command: leave it local until it has text.
        return;
      }
      // While a write is still in flight the baseline has not advanced yet,
      // so a list matching it may be a revert that must still queue.
      if (
        current.pendingSaves === 0 &&
        sameCommands(nonBlankCommands(current.commands), current.baseline)
      ) {
        return;
      }
      void saveRef.current(current.commands);
    },
    [draftScope]
  );

  const move = useCallback(
    (index: number, delta: number) => {
      const current = readCommandsDraft(draftScope, draftRef.current);
      const next = moveCommand(current.commands, index, delta);
      if (sameCommands(next, current.commands)) {
        return;
      }
      const target = Math.max(0, Math.min(current.commands.length - 1, index + delta));
      const nextRowIds = [...current.rowIds];
      const [movedId] = nextRowIds.splice(index, 1);
      if (movedId !== undefined) {
        nextRowIds.splice(target, 0, movedId);
      }
      updateDraft(record => ({
        ...record,
        commands: next,
        rowIds: nextRowIds,
      }));
      void saveRef.current(next);
    },
    [draftScope, updateDraft]
  );

  const remove = useCallback(
    (index: number) => {
      const current = readCommandsDraft(draftScope, draftRef.current);
      const next = removeCommand(current.commands, index);
      if (next.length === current.commands.length) {
        return;
      }
      updateDraft(record => ({
        ...record,
        commands: next,
        rowIds: current.rowIds.filter((_, rowIndex) => rowIndex !== index),
      }));
      void saveRef.current(next);
    },
    [draftScope, updateDraft]
  );

  const add = useCallback(() => {
    updateDraft(current => {
      const next = addCommand(current.commands);
      if (next.length === current.commands.length) {
        return current;
      }
      return {
        ...current,
        commands: next,
        rowIds: [...current.rowIds, current.nextRowId],
        nextRowId: current.nextRowId + 1,
      };
    });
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
      const current = readCommandsDraft(draftScope, draftRef.current);
      // eslint-disable-next-line no-await-in-loop -- each pass persists the newest list before the next check
      const saved = await save(current.commands);
      if (!mountedRef.current) {
        // The save queue already advanced or kept the canonical baseline even
        // though this screen is gone.
        return;
      }
      if (!saved) {
        leavingRef.current = false;
        return;
      }
      const after = readCommandsDraft(draftScope, draftRef.current);
      if (sameCommands(nonBlankCommands(after.commands), after.baseline)) {
        // The canonical record is clean against server truth, so the next
        // mount knows this list is saved without replaying or resending it.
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
              key={draft.rowIds[index] ?? index}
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
