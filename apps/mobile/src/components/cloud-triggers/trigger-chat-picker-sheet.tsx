/**
 * The existing-chat picker: a searchable list of the caller's or organization's
 * recent Cloud Agent workspaces, backed by `webhookTriggers.listChatTargets`.
 *
 * The sheet shows the same four states as every other data surface: skeletons
 * while the read is in flight, a retryable error when it fails, an empty or
 * search-miss state, and selectable rows once the list lands.
 */

import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { ChoiceRow } from '@/components/ui/choice-row';
import { MessageSquare, SearchX } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SearchField } from '@/components/ui/search-field';
import { foldForSearch } from '@/i18n/fold-for-search';
import { type CloudTriggerChatTarget } from '@/lib/cloud-triggers/trigger-draft';
import { useTriggerChatTargets } from '@/lib/cloud-triggers/use-trigger-options';
import { CONTROL_TO_STATE_GAP_CLASS } from '@/lib/layout';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';

const LIST_STYLE = { flex: 1 } satisfies ViewStyle;
const LIST_CONTENT_STYLE = { paddingBottom: 16 } satisfies ViewStyle;
const SKELETON_ROWS = [0, 1, 2, 3];

type TriggerChatPickerSheetProps = Readonly<{
  organizationId?: string;
  selectedId: string;
  onSelect: (chat: CloudTriggerChatTarget) => void;
  onClose: () => void;
}>;

export function TriggerChatPickerSheet({
  organizationId,
  selectedId,
  onSelect,
  onClose,
}: TriggerChatPickerSheetProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const { chats, isLoading, isError, refetch } = useTriggerChatTargets(organizationId, true);
  const [visible, setVisible] = useState(true);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const listRef = useRef<FlashListRef<CloudTriggerChatTarget>>(null);
  const visibleChats = useMemo(() => {
    const query = foldForSearch(deferredSearch).trim();
    if (query.length === 0) {
      return chats;
    }
    return chats.filter(
      chat =>
        foldForSearch(chat.title ?? '').includes(query) ||
        foldForSearch(chat.workspaceName ?? '').includes(query) ||
        foldForSearch(chat.id).includes(query)
    );
  }, [chats, deferredSearch]);
  const isSearching = deferredSearch.trim().length > 0;
  const hide = () => {
    setVisible(false);
  };
  const dismiss = () => {
    hide();
    onClose();
  };
  const handleSelect = useCallback(
    (chat: CloudTriggerChatTarget) => {
      dismissSearchPickerKeyboard();
      onSelect(chat);
    },
    [onSelect]
  );
  const keyExtractor = useCallback(
    (chat: CloudTriggerChatTarget | undefined, index: number) =>
      chat === undefined ? String(index) : chat.id,
    []
  );
  const renderItem = useCallback(
    ({ item }: { item: CloudTriggerChatTarget | undefined }) => {
      // A stale index past the end of the rows when FlashList asks for one.
      if (item === undefined) {
        return null;
      }
      return (
        <ChoiceRow
          label={item.title?.trim() ? item.title.trim() : t('cloudAgent.triggers.untitledChat')}
          description={item.workspaceName ?? item.id}
          selected={item.id === selectedId}
          onPress={() => {
            handleSelect(item);
          }}
        />
      );
    },
    [handleSelect, selectedId, t]
  );

  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [deferredSearch]);

  let body = null;
  if (isLoading) {
    body = (
      <RowGroup className="mx-4">
        {SKELETON_ROWS.map(row => (
          <RowSkeleton key={row} subtitle />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = (
      <QueryError
        placement="top"
        inset="gutter"
        variant="server"
        title={t('cloudAgent.triggers.couldNotLoadChats')}
        onRetry={refetch}
      />
    );
  } else if (visibleChats.length === 0) {
    body = (
      <EmptyState
        placement="top"
        compact
        inset="gutter"
        className={CONTROL_TO_STATE_GAP_CLASS}
        icon={isSearching ? SearchX : MessageSquare}
        title={
          isSearching ? t('agentChat.repoPicker.noMatches') : t('cloudAgent.triggers.noRecentChats')
        }
        description={isSearching ? t('agents.sessionList.tryDifferentSearch') : undefined}
      />
    );
  }

  return (
    <SessionPageSheet visible={visible} onClose={hide} onDismiss={dismiss}>
      <SheetHeader
        title={t('cloudAgent.triggers.recentChats')}
        onDone={hide}
        doneLabel={t('common.done')}
        topInset="ios-page-sheet"
      />
      <SearchField
        className="mx-4 my-3"
        placeholder={t('cloudAgent.triggers.searchChats')}
        hasText={search !== ''}
        onChangeText={setSearch}
      />
      {body === null ? (
        <FlashList<CloudTriggerChatTarget>
          ref={listRef}
          nestedScrollEnabled
          style={LIST_STYLE}
          contentContainerStyle={LIST_CONTENT_STYLE}
          data={visibleChats}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          showsVerticalScrollIndicator={false}
          maintainVisibleContentPosition={{ disabled: true }}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
        />
      ) : (
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentContainerClassName="pb-4"
          {...SEARCHABLE_PICKER_LIST_PROPS}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
