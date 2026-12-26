import { FlashList } from '@shopify/flash-list';
import { type ReactNode } from 'react';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EmptyState } from '@/components/empty-state';
import { PickerSheet } from '@/components/picker-sheet';
import { QueryError } from '@/components/query-error';
import { ChoiceRow } from '@/components/ui/choice-row';
import { Mic } from '@/components/ui/icons';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { useSideInsetMarginStyle } from '@/lib/screen-insets';
import { useTranscriptionModels } from '@/lib/hooks/use-transcription-models';
import { useOrganization } from '@/lib/organization-context';
import {
  useGatewayTranscriptionModel,
  useGatewayTranscriptionModelLoaded,
  writeGatewayTranscriptionModel,
} from '@/lib/voice-input/gateway/gateway-transcription-preference';
import {
  resolveTranscriptionModelSelectionStatus,
  selectTranscriptionModel,
} from '@/lib/voice-input/gateway/gateway-transcription-model-selection';

// The picker sheet renders its own scroll container (`scrollable={false}`), so
// the list fills the sheet's body. Rows own the page gutter, so the list adds
// none of its own.
const listStyle = { flex: 1 } satisfies ViewStyle;
const listContentContainerStyle = { paddingBottom: 16 } satisfies ViewStyle;

// Static skeleton rows: count and shape match the real ChoiceRow rows so the
// swap never moves layout and never shows a shape the loaded row will not have.
const SKELETON_ROW_COUNT = 6;

function SkeletonRows() {
  return (
    <View className="pt-1">
      {Array.from({ length: SKELETON_ROW_COUNT }, (_, index) => (
        <RowSkeleton
          // eslint-disable-next-line react/no-array-index-key -- static skeleton rows, no reordering
          key={index}
          subtitle
          className={index < SKELETON_ROW_COUNT - 1 ? 'border-b-[0.5px] border-hair-soft' : ''}
        />
      ))}
    </View>
  );
}

/**
 * Picks the gateway transcription model for voice input. Writes the
 * SecureStore-backed store directly — no picker bridge — and dismisses on
 * selection, mirroring the language picker's route shell.
 */
export function TranscriptionModelPickerSheet() {
  const { t } = useTranslation();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const colors = useThemeColors();
  const sideInsetMarginStyle = useSideInsetMarginStyle();
  const { organizationId } = useOrganization();
  // Scope the catalogue to the selected organization so rows match the scoped upload.
  const { models, isLoading, isError, refetch } = useTranscriptionModels(
    organizationId ?? undefined
  );
  const storedModel = useGatewayTranscriptionModel();
  const modelStoreLoaded = useGatewayTranscriptionModelLoaded();
  // Shared helpers own default selection and hold skeletons until the store settles.
  const selectedModelId = selectTranscriptionModel(models, storedModel)?.id;
  const status = resolveTranscriptionModelSelectionStatus({
    enabled: true,
    isLoading,
    isError,
    modelStoreLoaded,
    models,
    stored: storedModel,
  });
  const contentByStatus = {
    loading: <SkeletonRows />,
    error: <QueryError title={t('transcriptionModel.loadFailed')} onRetry={() => void refetch()} />,
    empty: (
      <EmptyState
        icon={Mic}
        title={t('transcriptionModel.emptyTitle')}
        description={t('transcriptionModel.emptyDescription')}
      />
    ),
    off: null,
    unavailable: null,
    ready: null,
  } satisfies Record<typeof status, ReactNode>;
  const content = contentByStatus[status] ?? (
    <FlashList
      nestedScrollEnabled
      style={[listStyle, { backgroundColor: colors.background }, sideInsetMarginStyle]}
      contentContainerStyle={listContentContainerStyle}
      data={models}
      keyExtractor={item => item.id}
      ListFooterComponent={<View style={{ height: insets.bottom }} pointerEvents="none" />}
      renderItem={({ item, index }) => (
        <ChoiceRow
          label={item.name}
          description={item.id}
          className={index < models.length - 1 ? 'border-b-[0.5px] border-hair-soft' : undefined}
          selected={selectedModelId === item.id}
          onPress={() => {
            writeGatewayTranscriptionModel({ id: item.id, name: item.name });
            router.back();
          }}
        />
      )}
    />
  );
  return (
    <PickerSheet
      title={t('transcriptionModel.title')}
      doneLabel={t('common.done')}
      onDone={() => {
        router.back();
      }}
      onCancel={() => {
        router.back();
      }}
      scrollable={false}
    >
      {content}
    </PickerSheet>
  );
}
