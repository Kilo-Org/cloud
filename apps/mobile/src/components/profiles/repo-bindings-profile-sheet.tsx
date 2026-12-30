import { FlashList } from '@shopify/flash-list';
import { memo, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState, StateAction } from '@/components/empty-state';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Plus, SlidersHorizontal } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { type AgentProfileMetadataItem } from '@/lib/hooks/agent-profile-types';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';

// FlashList takes `style`/`contentContainerStyle` (never `className`), and the
// list fills the sheet's body. The list owns the padded bottom previously
// carried by the ScrollView's `pb-4`.
const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentStyle = { paddingBottom: 16 } satisfies ViewStyle;

type ProfilePickerSheetProps = Readonly<{
  profiles: readonly AgentProfileMetadataItem[];
  isLoading: boolean;
  isError: boolean;
  /** The failed read's error, classified by the shared selector. */
  error: unknown;
  isRefetching: boolean;
  selectedProfileId: string;
  /** The empty state's explanation, worded for the context the list reads. */
  emptyDescription: string;
  /**
   * Opens the profile create screen. Absent when this context cannot create a
   * profile, so the empty state never points at an action it does not offer.
   */
  onCreateProfile?: (() => void) | undefined;
  onRetry: () => void;
  onSelect: (profileId: string) => void;
  onClose: () => void;
}>;

/**
 * One profile option: the name, the default-profile caption, and the selection
 * tick. Memoized so selection and unrelated sheet renders only re-render the
 * row whose own props changed.
 */
const ProfileOptionRow = memo(function ProfileOptionRow({
  profile,
  description,
  isSelected,
  onSelect,
}: Readonly<{
  profile: AgentProfileMetadataItem;
  description: string | undefined;
  isSelected: boolean;
  onSelect: (profile: AgentProfileMetadataItem) => void;
}>) {
  return (
    <ChoiceRow
      label={profile.name}
      description={description}
      selected={isSelected}
      onPress={() => {
        onSelect(profile);
      }}
    />
  );
});

/**
 * The Add form's profile picker: one tap-to-select row per profile in the
 * context (org profiles in an org context, personal profiles otherwise),
 * matching the web dialog's `Select profile` list. Mounted only while open, and
 * presented through `SessionPageSheet` so it is a real sheet from either call
 * site rather than content laid into the caller's column.
 */
export function ProfilePickerSheet({
  profiles,
  isLoading,
  isError,
  error,
  isRefetching,
  selectedProfileId,
  emptyDescription,
  onCreateProfile,
  onRetry,
  onSelect,
  onClose,
}: Readonly<ProfilePickerSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const connectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({ error, connectivity });
  const handleSelect = useCallback(
    (profile: AgentProfileMetadataItem) => {
      onSelect(profile.id);
    },
    [onSelect]
  );
  const defaultDescription = t('profiles.defaultSectionTitle');
  // Hoisted so the virtualized list keeps one renderer identity across
  // unrelated sheet renders; FlashList's memoized cell compares `renderItem`
  // by identity before re-rendering a mounted row.
  const keyExtractor = useCallback(
    (profile: AgentProfileMetadataItem | undefined, index: number) =>
      profile === undefined ? String(index) : profile.id,
    []
  );
  const renderItem = useCallback(
    ({ item }: { item: AgentProfileMetadataItem | undefined }) => {
      // A stale index past the end of the rows when FlashList asks for one.
      if (item === undefined) {
        return null;
      }
      return (
        <ProfileOptionRow
          profile={item}
          description={item.isDefault ? defaultDescription : undefined}
          isSelected={item.id === selectedProfileId}
          onSelect={handleSelect}
        />
      );
    },
    [defaultDescription, handleSelect, selectedProfileId]
  );

  let body = null;
  if (isLoading) {
    body = <RowSkeleton />;
  } else if (isError) {
    body = (
      <QueryError
        variant={readError.variant}
        placement="top"
        inset="gutter"
        title={readError.titleKey ? t(readError.titleKey) : undefined}
        message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
        onRetry={readError.showRetry ? onRetry : undefined}
        isRetrying={isRefetching}
      />
    );
  } else if (profiles.length === 0) {
    body = (
      <EmptyState
        icon={SlidersHorizontal}
        title={t('profiles.emptyTitle')}
        description={emptyDescription}
        placement="top"
        inset="gutter"
        action={
          onCreateProfile === undefined ? undefined : (
            <StateAction label={t('profiles.createAction')} icon={Plus} onPress={onCreateProfile} />
          )
        }
      />
    );
  }

  return (
    <SessionPageSheet visible onClose={onClose}>
      <SheetHeader
        title={t('profiles.repoBindings.profile')}
        onDone={onClose}
        onCancel={onClose}
        doneLabel={t('common.done')}
        cancelLabel={t('common.cancel')}
        topInset="ios-page-sheet"
      />
      {body === null ? (
        <FlashList<AgentProfileMetadataItem>
          nestedScrollEnabled
          style={listStyle}
          contentContainerStyle={listContentStyle}
          data={profiles}
          showsVerticalScrollIndicator={false}
          maintainVisibleContentPosition={{ disabled: true }}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
        />
      ) : (
        <ScrollView
          className="flex-1"
          contentContainerClassName="pb-4"
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {body}
        </ScrollView>
      )}
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}
