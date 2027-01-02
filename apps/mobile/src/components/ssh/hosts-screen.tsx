import { FlashList } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  namedSessionTitle,
  useUserSessionTitlesRevision,
} from '@/components/agents/session-detail-rename-state';
import { DetailScreenScrollView } from '@/components/detail-screen';
import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { HostListRow } from '@/components/ssh/host-list-row';
import { SshHostsActions } from '@/components/ssh/hosts-actions';
import { SandboxListRow } from '@/components/ssh/sandbox-list-row';
import { SshStorageError } from '@/components/ssh/ssh-storage-error';
import { useConfirmDialog } from '@/components/ui/dialog';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Download, Plus, Server } from '@/components/ui/icons';
import { MenuSheet, type MenuSheetOption } from '@/components/ui/menu-sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { CLOUD_AGENT_CONNECTION_ID } from '@/lib/active-sessions-live';
import { useActiveSessions } from '@/lib/active-sessions-query';
import { type SshHost } from '@/lib/ssh/hosts';
import {
  SSH_HOST_IMPORT_ROUTE,
  SSH_HOST_NEW_ROUTE,
  sshFilesPath,
  sshHostPath,
  sshSandboxPath,
  sshSessionPath,
} from '@/lib/ssh/routes';
import { useOrganization } from '@/lib/organization-context';
import { openSession } from '@/lib/ssh/session/manager';
import { useSshHostMutations, useSshHosts } from '@/lib/ssh/use-ssh';
import { useDetailScreenBottomPadding, useSideInsetStyle } from '@/lib/screen-insets';

const SKELETON_ROWS = [0, 1, 2];

function keyExtractor(host: SshHost): string {
  return host.id;
}

/** The stored hosts, and the way to add, edit, delete or trust one. */
export function SshHostsScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const { confirm, dialog } = useConfirmDialog();
  // The row, its spoken label and the terminal route all derive from one
  // canonical title, and repaint when the user-title store changes.
  const titlesRevision = useUserSessionTitlesRevision();
  const { organizationId } = useOrganization();
  const hosts = useSshHosts();
  // Read the selected context's cache, which is the scope the app-level live
  // sync attaches to, so the sandbox rows follow socket updates and floor polls.
  const activeSessions = useActiveSessions({ organizationId });
  const { remove } = useSshHostMutations();
  const bottomClearance = useDetailScreenBottomPadding();
  const sideInsetStyle = useSideInsetStyle();
  const [menuHost, setMenuHost] = useState<SshHost | null>(null);

  // A menu row's action runs once the sheet is gone: an edit pushes a route and
  // a delete presents a confirm, and neither may start inside a dismissing
  // sheet. A sheet the person dismisses themselves runs nothing.
  const pendingActionRef = useRef<(() => void) | null>(null);
  const menuDismissedItselfRef = useRef(false);

  const hostsById = useMemo(
    () => new Map((hosts.data ?? []).map(host => [host.id, host])),
    [hosts.data]
  );
  // A live cloud session is a sandbox a terminal can open into. The tray lists
  // the live ones already; only a row that carries its runtime id can be
  // addressed.
  const sandboxes = useMemo(
    () =>
      (activeSessions.data?.sessions ?? []).flatMap(session => {
        const cloudAgentSessionId = session.cloudAgentSessionId;
        return session.connectionId === CLOUD_AGENT_CONNECTION_ID &&
          cloudAgentSessionId !== undefined
          ? [{ session, cloudAgentSessionId }]
          : [];
      }),
    [activeSessions.data]
  );

  function runPendingAction() {
    const action = pendingActionRef.current;
    pendingActionRef.current = null;
    const dismissedItself = menuDismissedItselfRef.current;
    menuDismissedItselfRef.current = false;
    if (action && !dismissedItself) {
      action();
    }
  }

  function chooseAction(action: () => void) {
    pendingActionRef.current = action;
    menuDismissedItselfRef.current = false;
    setMenuHost(null);
  }

  function confirmDelete(host: SshHost) {
    confirm({
      title: t('common.deleteTitle', { label: host.label }),
      message: t('ssh.hosts.deleteMessage'),
      confirmLabel: t('common.delete'),
      onConfirm: () => {
        remove.mutate(host.id, {
          onError: () => {
            announcingToast.error(t('ssh.hosts.deleteFailed'));
          },
        });
      },
    });
  }

  function actionFor(host: SshHost, index: number): (() => void) | null {
    if (index === 0) {
      // The browser reads the files of a session, so this opens one and lands
      // on its files instead of its terminal.
      return () => {
        router.push(sshFilesPath(openSession(host)));
      };
    }
    if (index === 1) {
      return () => {
        router.push(sshHostPath(host.id));
      };
    }
    if (index === 2) {
      return () => {
        confirmDelete(host);
      };
    }
    return null;
  }

  const openHostSession = useCallback(
    (host: SshHost) => {
      router.push(sshSessionPath(openSession(host)));
    },
    [router]
  );
  const openHostMenu = useCallback((host: SshHost) => {
    setMenuHost(host);
  }, []);
  const renderHostItem = useCallback(
    ({ item }: { item: SshHost }) => (
      <View className="px-4 pb-2">
        <HostListRow
          host={item}
          jumpHost={item.jumpHostId === null ? null : (hostsById.get(item.jumpHostId) ?? null)}
          onPress={openHostSession}
          onLongPress={openHostMenu}
        />
      </View>
    ),
    [hostsById, openHostSession, openHostMenu]
  );

  const sandboxRows = useMemo(
    () =>
      sandboxes.map(({ session, cloudAgentSessionId }) => {
        const title = namedSessionTitle(session.title, session.id) ?? t('ssh.sandboxes.unnamed');
        return (
          <SandboxListRow
            key={session.id}
            session={session}
            accessibilityLabel={t('ssh.sandboxes.open', { title })}
            onPress={() => {
              router.push(
                sshSandboxPath({
                  cloudAgentSessionId,
                  title,
                  ...(session.organizationId == null
                    ? {}
                    : { organizationId: session.organizationId }),
                })
              );
            }}
          />
        );
      }),
    // eslint-disable-next-line react/exhaustive-deps -- the titles revision is a real input: `namedSessionTitle` reads the recorded-titles store, so the rows and route titles must re-derive when it ticks.
    [sandboxes, router, t, titlesRevision]
  );
  const addHostAction = (
    <StateAction
      label={t('ssh.hosts.addHost')}
      icon={Plus}
      onPress={() => {
        router.push(SSH_HOST_NEW_ROUTE);
      }}
    />
  );

  const showAdd = (hosts.data?.length ?? 0) > 0 || sandboxes.length > 0;
  let body: ReactNode = null;
  if (hosts.isPending) {
    body = (
      <View className="gap-2 px-4 pt-4">
        {SKELETON_ROWS.map(row => (
          <Skeleton key={row} className="h-21 rounded-lg" />
        ))}
      </View>
    );
  } else if (hosts.isError) {
    body = (
      <SshStorageError
        error={hosts.error}
        onRetry={() => void hosts.refetch()}
        isRetrying={hosts.isFetching}
      />
    );
  } else if (hosts.data.length === 0 && sandboxes.length === 0) {
    body = (
      <EmptyState
        icon={Server}
        title={t('ssh.hosts.emptyTitle')}
        description={t('ssh.hosts.emptyDescription')}
        action={
          <View className="gap-2">
            {addHostAction}
            <StateAction
              label={t('ssh.hosts.importConfig')}
              icon={Download}
              emphasis="quiet"
              onPress={() => {
                router.push(SSH_HOST_IMPORT_ROUTE);
              }}
            />
          </View>
        }
      />
    );
  } else if (hosts.data.length === 0) {
    // Live sandboxes can exist with no stored hosts. The host list mounts only
    // once it has rows: FlashList mis-lays-out an empty → populated transition
    // on the list that was already mounted with no data.
    body = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-2 pt-4"
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-2 px-4 pb-2">
          <Eyebrow>{t('ssh.sandboxes.title')}</Eyebrow>
          {sandboxRows}
        </View>
        <EmptyState
          placement="top"
          inset="gutter"
          icon={Server}
          title={t('ssh.hosts.emptyTitle')}
          description={t('ssh.hosts.emptyDescription')}
          action={addHostAction}
        />
      </DetailScreenScrollView>
    );
  } else {
    body = (
      // FlashList cannot take className, so the side insets wrap the list and
      // the gutter and bottom clearance live in its content style.
      <View className="flex-1" style={sideInsetStyle}>
        <FlashList
          data={hosts.data}
          keyExtractor={keyExtractor}
          renderItem={renderHostItem}
          contentContainerStyle={{ paddingBottom: bottomClearance }}
          showsVerticalScrollIndicator={false}
          ListHeaderComponent={
            <View className={sandboxes.length > 0 ? 'gap-2 px-4 pt-4 pb-4' : 'pt-4'}>
              {sandboxes.length > 0 ? <Eyebrow>{t('ssh.sandboxes.title')}</Eyebrow> : null}
              {sandboxRows}
            </View>
          }
        />
      </View>
    );
  }

  const menuOptions: MenuSheetOption[] =
    menuHost === null
      ? []
      : [
          { label: t('ssh.files.openAction') },
          { label: t('ssh.editor.editTitle') },
          { label: t('common.delete'), destructive: true },
        ];

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('ssh.title')}
        headerRight={<SshHostsActions showAdd={showAdd} />}
        headerRightWidth={showAdd ? 96 : 48}
      />
      {body}
      <MenuSheet
        visible={menuHost !== null}
        title={menuHost?.label}
        options={menuOptions}
        cancelLabel={t('common.cancel')}
        onClose={() => {
          setMenuHost(null);
        }}
        onDismiss={runPendingAction}
        onRequestDismiss={() => {
          menuDismissedItselfRef.current = true;
          return true;
        }}
        onSelect={index => {
          if (menuHost === null) {
            return;
          }
          const action = actionFor(menuHost, index);
          if (action) {
            chooseAction(action);
          }
        }}
      />
      {dialog}
    </View>
  );
}
