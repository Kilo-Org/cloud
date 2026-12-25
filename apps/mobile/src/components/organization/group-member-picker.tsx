import { FlashList, type FlashListRef, type ListRenderItemInfo } from '@shopify/flash-list';
import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { View, type ViewStyle } from 'react-native';
import { useTranslation } from 'react-i18next';

import {
  type OrgGroupMemberOption,
  type OrgGroupMemberPickerState,
} from '@/components/organization/org-group-form-model';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { QueryError } from '@/components/query-error';
import { Button } from '@/components/ui/button';
import { ChoiceRow } from '@/components/ui/choice-row';
import {
  RowGroup,
  RowGroupItem,
  rowGroupPosition,
  type RowGroupPosition,
} from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';

/** A member row is a 48pt row with a one-line caption; 68pt keeps the caption in view. */
const MEMBER_ROW_HEIGHT = 68;
/** The picker is an inline list inside the form's scroll view, so it never takes the screen. */
const MAX_MEMBER_LIST_HEIGHT = 320;
const MAINTAIN_VISIBLE_CONTENT_POSITION = { disabled: true } as const;

/**
 * FlashList needs a concrete viewport and must not flex inside the form's
 * ScrollView. The select-all row and every visible member share the bounded
 * height so a short list stays compact and a long one scrolls in place.
 */
function memberListStyle(rowCount: number): ViewStyle {
  return {
    flex: 0,
    height: Math.min(MAX_MEMBER_LIST_HEIGHT, Math.max(rowCount, 1) * MEMBER_ROW_HEIGHT),
  };
}

type GroupMemberPickerProps = Readonly<{
  /** The picker's phase: a pending or failed fetch never reads as an empty search. */
  picker: OrgGroupMemberPickerState;
  /** The failed query, mapped to a retryable or terminal view only in the error phase. */
  error: unknown;
  isRetrying: boolean;
  onRetry: () => void;
  /** The members the search leaves visible, in the order the server sent them. */
  visibleMembers: readonly OrgGroupMemberOption[];
  memberIds: readonly string[];
  allVisibleSelected: boolean;
  busy: boolean;
  /** Whether the server has another page after the loaded members. */
  hasMore: boolean;
  isLoadingMore: boolean;
  loadMoreFailed: boolean;
  onLoadMore: () => void;
  onToggleAll: (selected: boolean) => void;
  onToggleMember: (memberId: string, selected: boolean) => void;
}>;

type SelectAllVisibleRowProps = Readonly<{
  label: string;
  selected: boolean;
  disabled: boolean;
  position: RowGroupPosition;
  onToggleAll: (selected: boolean) => void;
}>;

/** The select-all control keeps the grouped card's top edge and only re-renders when its state changes. */
const SelectAllVisibleRow = memo(function SelectAllVisibleRow({
  label,
  selected,
  disabled,
  position,
  onToggleAll,
}: SelectAllVisibleRowProps) {
  return (
    <RowGroupItem position={position}>
      <ChoiceRow
        label={label}
        selected={selected}
        multi
        disabled={disabled}
        onPress={() => {
          onToggleAll(!selected);
        }}
      />
    </RowGroupItem>
  );
});

type MemberPickerRowProps = Readonly<{
  member: OrgGroupMemberOption;
  selected: boolean;
  disabled: boolean;
  position: RowGroupPosition;
  onToggleMember: (memberId: string, selected: boolean) => void;
}>;

/** One virtualized member cell; unchanged rows skip rendering while another member toggles. */
const MemberPickerRow = memo(function MemberPickerRow({
  member,
  selected,
  disabled,
  position,
  onToggleMember,
}: MemberPickerRowProps) {
  return (
    <RowGroupItem position={position}>
      <ChoiceRow
        label={member.name}
        description={member.email}
        selected={selected}
        multi
        disabled={disabled}
        onPress={() => {
          onToggleMember(member.id, !selected);
        }}
      />
    </RowGroupItem>
  );
});

/**
 * The group's member selection. Its own loading, failure and empty states keep a
 * pending or failed members query from claiming there is no member to pick.
 */
export function GroupMemberPicker({
  picker,
  error,
  isRetrying,
  onRetry,
  visibleMembers,
  memberIds,
  allVisibleSelected,
  busy,
  hasMore,
  isLoadingMore,
  loadMoreFailed,
  onLoadMore,
  onToggleAll,
  onToggleMember,
}: GroupMemberPickerProps) {
  const { t } = useTranslation();
  const listRef = useRef<FlashListRef<OrgGroupMemberOption>>(null);
  const selectedMemberIds = useMemo(() => new Set(memberIds), [memberIds]);

  // A narrowed search draws a new first row under the current offset, so a deep
  // scroll would leave the matching members above the 320pt viewport. Appending
  // another page keeps the first member, so Load more preserves the scroll.
  const firstMemberId = visibleMembers[0]?.id;
  useEffect(() => {
    if (firstMemberId !== undefined) {
      listRef.current?.scrollToOffset({ offset: 0, animated: false });
    }
  }, [firstMemberId]);

  const listStyle = useMemo(
    () => memberListStyle(visibleMembers.length + 1),
    [visibleMembers.length]
  );

  const keyExtractor = useCallback(
    (member: OrgGroupMemberOption | undefined, index: number) => member?.id ?? String(index),
    []
  );

  // FlashList can ask for an index past the end of a shorter rows array from a
  // render React discarded; the row is then undefined and renders nothing.
  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<OrgGroupMemberOption | undefined>) => {
      if (!item) {
        return null;
      }
      return (
        <MemberPickerRow
          member={item}
          selected={selectedMemberIds.has(item.id)}
          disabled={busy}
          position={rowGroupPosition({ first: false, last: index === visibleMembers.length - 1 })}
          onToggleMember={onToggleMember}
        />
      );
    },
    [busy, onToggleMember, selectedMemberIds, visibleMembers.length]
  );

  if (picker.kind === 'loading') {
    return (
      <RowGroup>
        <RowSkeleton />
        <RowSkeleton />
        <RowSkeleton />
      </RowGroup>
    );
  }
  if (picker.kind === 'error') {
    const errorView = selectOrgListErrorView(error);
    return (
      <QueryError
        variant={errorView.variant}
        placement="static"
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isRetrying}
      />
    );
  }
  if (picker.kind === 'empty') {
    return <Text variant="muted">{t('organization.groups.membersEmpty')}</Text>;
  }
  return (
    <>
      <FlashList<OrgGroupMemberOption>
        ref={listRef}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        style={listStyle}
        data={visibleMembers}
        keyExtractor={keyExtractor}
        maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
        ListHeaderComponent={
          <SelectAllVisibleRow
            label={t('organization.groups.selectAllVisible')}
            selected={allVisibleSelected}
            disabled={busy}
            position={rowGroupPosition({ first: true, last: visibleMembers.length === 0 })}
            onToggleAll={onToggleAll}
          />
        }
        renderItem={renderItem}
      />
      {hasMore || loadMoreFailed ? (
        <View className="items-center gap-2 py-2">
          {loadMoreFailed ? (
            <Text variant="caption" className="text-center">
              {t('common.couldNotLoadMore')}
            </Text>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onPress={onLoadMore}
            loading={isLoadingMore}
            accessibilityLabel={t(loadMoreFailed ? 'common.retry' : 'common.loadMore')}
          >
            <Text>{t(loadMoreFailed ? 'common.retry' : 'common.loadMore')}</Text>
          </Button>
        </View>
      ) : null}
    </>
  );
}
