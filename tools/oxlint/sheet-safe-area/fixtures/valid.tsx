const FULL_WINDOW_SNAP_POINTS = ['100%'];

export function SessionPageSheetWithBottomSpacer() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView className="flex-1">
        <Text />
      </ScrollView>
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
}

export function SessionPageSheetWithDetailBottomPadding() {
  const bottomPadding = useDetailScreenBottomPadding();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView style={{ paddingBottom: bottomPadding }}>
        <Text />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function SessionPageSheetWithDestructuredScreenInsets() {
  const { bottom } = useScreenInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: bottom }} />
    </SessionPageSheet>
  );
}

export function FullWindowSheetWithDirectBottomAccess() {
  return (
    <Sheet visible snapPoints={FULL_WINDOW_SNAP_POINTS} onClose={() => {}}>
      <ScrollView style={{ paddingBottom: useSafeAreaInsets().bottom }}>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function FullWindowSheetWithDestructuredBottom() {
  const { bottom: bottomInset } = useSafeAreaInsets();
  return (
    <Sheet visible snapPoints={['100%']} onClose={() => {}}>
      <View>
        <ScrollView>
          <Text />
        </ScrollView>
      </View>
      <View style={{ height: bottomInset }} />
    </Sheet>
  );
}

export function PartialDetentSheetDoesNotNeedSheetSpacer() {
  return (
    <Sheet visible snapPoints={['50%']} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function AutoDetentSheetDoesNotNeedSheetSpacer() {
  return (
    <Sheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function MixedDetentsAreNotFullWindow() {
  return (
    <Sheet visible snapPoints={['50%', '100%']} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function NonScrollableFullWindowSheetIsFine() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <View>
        <Text />
      </View>
    </SessionPageSheet>
  );
}

export function ScrollableOutsideSheetsIsFine() {
  return (
    <View>
      <ScrollView>
        <Text />
      </ScrollView>
    </View>
  );
}
