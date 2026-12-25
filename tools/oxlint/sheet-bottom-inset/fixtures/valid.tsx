import { FlashList } from '@shopify/flash-list';
import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { SessionMessageList } from '@/components/agents/session-message-list';
import { ReviewSpectator } from '@/components/code-reviewer/review-spectator';
import { useDetailScreenBottomPadding } from '@/lib/screen-insets';

const noop = () => {};

export function HeightSpacerSheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
}

export function PaddingSpacerSheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ paddingBottom: insets.bottom }} />
    </SessionPageSheet>
  );
}

export function DestructuredBottomSheet() {
  const { bottom } = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ height: bottom + 16 }} />
    </SessionPageSheet>
  );
}

export function DetailPaddingScrollSheet() {
  const bottomPadding = useDetailScreenBottomPadding();
  return (
    <SessionPageSheet visible onClose={noop}>
      <ScrollView contentContainerStyle={{ paddingBottom: bottomPadding }}>
        <View />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function MessageListInsetSheet() {
  const insets = useSafeAreaInsets();
  const sheetBottomInset = Math.max(insets.bottom, 16);
  return (
    <SessionPageSheet visible onClose={noop}>
      <SessionMessageList contentBottomInset={sheetBottomInset} />
    </SessionPageSheet>
  );
}

export function FlashListSpacerSheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={noop}>
      <FlashList contentContainerStyle={{ paddingBottom: 16 }} />
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
}

export function NonScrollableSheet() {
  return (
    <SessionPageSheet visible onClose={noop}>
      <View style={{ paddingBottom: 24 }} />
    </SessionPageSheet>
  );
}

export function DelegatedScrollSheet() {
  return (
    <SessionPageSheet visible onClose={noop}>
      <ReviewSpectator />
    </SessionPageSheet>
  );
}

export function NestedSheetsEachSatisfied() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ height: insets.bottom }} />
      <SessionPageSheet visible onClose={noop}>
        <FlashList contentBottomInset={insets.bottom} />
      </SessionPageSheet>
    </SessionPageSheet>
  );
}
