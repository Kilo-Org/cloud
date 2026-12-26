const FULL_WINDOW_SNAP_POINTS = ['100%'];

export function MissingSessionPageSheetSpacer() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function MissingSheetLiteralSnapPointSpacer() {
  return (
    <Sheet visible snapPoints={['100%']} onClose={() => {}}>
      {<ScrollView /> /* reported */}
    </Sheet>
  );
}

export function MissingSheetConstantSnapPointSpacer() {
  return (
    <Sheet visible snapPoints={FULL_WINDOW_SNAP_POINTS} onClose={() => {}}>
      <View>{<ScrollView /> /* reported */}</View>
    </Sheet>
  );
}

export function TopInsetOnlyIsNotEnough() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <View style={{ paddingTop: insets.top, paddingBottom: 16 }}>
        {<ScrollView /> /* reported */}
      </View>
    </SessionPageSheet>
  );
}

export function ReportsEveryScrollableWithoutHandling() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
      {<FlashList /> /* reported */}
    </SessionPageSheet>
  );
}
