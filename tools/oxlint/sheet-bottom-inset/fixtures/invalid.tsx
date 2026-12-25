import { ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';

const noop = () => {};

export function FixedPaddingSheet() {
  return (
    <SessionPageSheet data-expect-report visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function FixedStylePaddingSheet() {
  return (
    <SessionPageSheet data-expect-report visible onClose={noop}>
      <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
        <View />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function FixedHeightSpacerSheet() {
  return (
    <SessionPageSheet data-expect-report visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ height: 16 }} />
    </SessionPageSheet>
  );
}

export function TopInsetOnlySheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet data-expect-report visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <View style={{ height: insets.top }} />
    </SessionPageSheet>
  );
}

export function NestedInnerInsetDoesNotSatisfyOuterSheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet data-expect-report visible onClose={noop}>
      <ScrollView contentContainerClassName="pb-6">
        <View />
      </ScrollView>
      <SessionPageSheet visible onClose={noop}>
        <ScrollView contentContainerClassName="pb-6">
          <View />
        </ScrollView>
        <View style={{ height: insets.bottom }} />
      </SessionPageSheet>
    </SessionPageSheet>
  );
}
