/**
 * The trigger form's recent-chat picker: a search field over the current
 * scope's Cloud Agent chats, and one tap-to-select row per chat.
 *
 * The sheet is presentational: the form owns the chat read and passes the four
 * list states in. Search filters by the chat title, workspace name and id, and
 * the selected row carries the radio state a screen reader announces.
 */

import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type ViewStyle } from 'react-native';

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
import { type TriggerChatTarget } from '@/lib/cloud-triggers/use-trigger-options';
import { dismissSearchPickerKeyboard, SEARCHABLE_PICKER_LIST_PROPS } from '@/lib/picker-list';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

const SKELETON_ROW_COUNT = 4;

const listStyle = { flex: 1 } satisfies ViewStyle;

type TriggerChatPickerSheetProps = Readonly<{
  /** Defaults to true, so a sheet mounted only while open needs no visible prop. */
  visible?: boolean;
  chats: readonly TriggerChatTarget[];
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  selectedId: string | null;
  onSelect: (chat: TriggerChatTarget) => void;
  onClose: () => void;
}>;

function chatTitle(chat: TriggerChatTarget, untitled: string): string {
  const title = chat.title?.trim() ?? '';
  return title.length > 0 ? title : untitled;
}

function chatDescription(chat: TriggerChatTarget): string {
  const workspaceName = chat.workspaceName?.trim() ?? '';
  return workspaceName.length > 0 ? workspaceName : chat.id;
}

function chatMatches(chat: TriggerChatTarget, query: string): boolean {
  if (query.length === 0) {
    return true;
  }
  return [chat.title ?? '', chat.workspaceName ?? '', chat.id].some(value =>
    foldForSearch(value).includes(query)
  );
}

export function TriggerChatPickerSheet({
  visible = true,
  chats,
  isLoading,
  isError,
  onRetry,
  selectedId,
  onSelect,
  onClose,
}: TriggerChatPickerSheetProps) {
  const { t } = useTranslation();
  const bottomPadding = useDetailScreenBottomPadding();
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const listRef = useRef<FlashListRef<TriggerChatTarget>>(null);
  const query = foldForSearch(deferredSearch.trim());
  const isSearching = deferredSearch.trim().length > 0;
  const visibleChats = useMemo(
    () => chats.filter(chat => chatMatches(chat, query)),
    [chats, query]
  );
  const keyExtractor = useCallback(
    (chat: TriggerChatTarget | undefined, index: number) =>
      chat === undefined ? String(index) : chat.id,
    []
  );
  const handleSelect = useCallback(
    (chat: TriggerChatTarget) => {
      dismissSearchPickerKeyboard();
      onSelect(chat);
    },
    [onSelect]
  );
  const renderItem = useCallback(
    ({ item }: { item: TriggerChatTarget | undefined }) => {
      if (item === undefined) {
        return null;
      }
      return (
        <ChoiceRow
          label={chatTitle(item, t('cloudAgent.triggers.untitledChat'))}
          description={chatDescription(item)}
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
      <RowGroup>
        {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
          <RowSkeleton key={index} subtitle />
        ))}
      </RowGroup>
    );
  } else if (isError) {
    body = (
      <QueryError
        placement="top"
        inset="gutter"
        variant="server"
        title={t('common.couldNotLoad')}
        onRetry={onRetry}
      />
    );
  } else if (visibleChats.length === 0) {
    body = (
      <EmptyState
        placement="top"
        compact
        inset="gutter"
        icon={isSearching ? SearchX : MessageSquare}
        title={
          isSearching
            ? t('cloudAgent.triggers.noChatsFound')
            : t('cloudAgent.triggers.noRecentChats')
        }
        description={
          isSearching
            ? t('agents.sessionList.tryDifferentSearch')
            : t('cloudAgent.triggers.noRecentChatsDescription')
        }
      />
    );
  }

  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('cloudAgent.triggers.recentChats')}
        onDone={onClose}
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
        <FlashList<TriggerChatTarget>
          ref={listRef}
          nestedScrollEnabled
          style={listStyle}
          contentContainerStyle={{ paddingBottom: bottomPadding }}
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
          contentContainerStyle={{ paddingBottom: bottomPadding }}
          {...SEARCHABLE_PICKER_LIST_PROPS}
          showsVerticalScrollIndicator={false}
        >
          {body}
        </ScrollView>
      )}
    </SessionPageSheet>
  );
}
