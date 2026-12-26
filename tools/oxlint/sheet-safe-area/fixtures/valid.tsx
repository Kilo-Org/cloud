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

export const AnonymousMemoSheetWithMap = memo(() => {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {['a', 'b'].map(item => (
        <View key={item}>
          <ScrollView>
            <Text />
          </ScrollView>
        </View>
      ))}
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
});

export const AnonymousForwardRefSheetWithMap = forwardRef((props, ref) => {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {['a'].map(item => (
        <View key={item}>
          <Animated.ScrollView ref={ref}>
            <Text />
          </Animated.ScrollView>
        </View>
      ))}
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
});

function LocalContentWithInset() {
  const insets = useSafeAreaInsets();
  return (
    <View>
      <Animated.ScrollView>
        <Text />
      </Animated.ScrollView>
      <View style={{ height: insets.bottom }} />
    </View>
  );
}

export function SheetWithLocalHelperContent() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <LocalContentWithInset />
    </SessionPageSheet>
  );
}

export function SheetWithLocalRenderBody() {
  const insets = useSafeAreaInsets();
  const renderBody = () => (
    <ScrollView>
      <Text />
    </ScrollView>
  );
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderBody()}
      <View style={{ height: insets.bottom }} />
    </SessionPageSheet>
  );
}

export function NestedSheetsEachWithOwnSpacer() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: insets.bottom }} />
      <SessionPageSheet visible onClose={() => {}}>
        <ScrollView>
          <Text />
        </ScrollView>
        <View style={{ height: insets.bottom }} />
      </SessionPageSheet>
    </SessionPageSheet>
  );
}

export function DestructuredBottomThroughDerivedValue() {
  const { bottom } = useSafeAreaInsets();
  const clearance = bottom + 0;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: clearance }} />
    </SessionPageSheet>
  );
}

export function ReassignedSnapPointsAreNotStatic() {
  let snapPoints = ['100%'];
  snapPoints = ['50%'];
  return (
    <Sheet visible snapPoints={snapPoints} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function SheetWithConditionalPaddingBottom() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView style={insets.bottom > 0 ? { paddingBottom: insets.bottom } : undefined}>
        <Text />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function SheetWithFlooredBottomInset() {
  const insets = useSafeAreaInsets();
  const bottomInset = Math.max(insets.bottom, 16);
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: bottomInset }} />
    </SessionPageSheet>
  );
}

export function SheetWithRenderPropFooterSpacer() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <FlatList
        data={[]}
        renderItem={({ item }) => (
          <View key={item}>
            <Text />
          </View>
        )}
        ListFooterComponent={() => <View style={{ height: insets.bottom }} />}
      />
    </SessionPageSheet>
  );
}

export function SheetWithConditionalRealClearance() {
  const insets = useSafeAreaInsets();
  const hasInset = insets.bottom > 0;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      {hasInset ? <View style={{ height: insets.bottom }} /> : null}
    </SessionPageSheet>
  );
}

function localBottomInset() {
  return useSafeAreaInsets().bottom;
}

export function SheetWithLocalBottomHelper() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: localBottomInset() }} />
    </SessionPageSheet>
  );
}

export function SheetWithMemoizedBottomStyle() {
  const insets = useSafeAreaInsets();
  const contentStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView contentContainerStyle={contentStyle}>
        <Text />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function DestructuredArraySnapPointIsNotStatic() {
  const { foo } = ['100%'];
  return (
    <Sheet visible snapPoints={foo} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function DestructuredTupleSnapPointIsNotStatic() {
  const [foo] = ['100%'];
  return (
    <Sheet visible snapPoints={foo} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}

export function DestructuredAliasSnapPointIsNotStatic() {
  const { foo } = FULL_WINDOW_SNAP_POINTS;
  return (
    <Sheet visible snapPoints={foo} onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
    </Sheet>
  );
}
