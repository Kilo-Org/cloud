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

const MemoFooterSpacer = memo(() => {
  const insets = useSafeAreaInsets();
  return <View style={{ height: insets.bottom }} />;
});

export function SheetWithMemoWrappedFooter() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <MemoFooterSpacer />
    </SessionPageSheet>
  );
}

function FunctionDeclarationFooter() {
  const insets = useSafeAreaInsets();
  return <View style={{ height: insets.bottom }} />;
}

export function SheetWithFunctionDeclarationFooter() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <FlatList
        data={[]}
        renderItem={() => <Text />}
        ListFooterComponent={FunctionDeclarationFooter}
      />
    </SessionPageSheet>
  );
}

export function DestructuredTitleDoesNotTraverseSiblingJsx() {
  const { title } = { title: 'x', body: <ScrollView /> };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <Text>{title}</Text>
    </SessionPageSheet>
  );
}

function styleWithBottomPadding(bottom: number) {
  return { paddingBottom: bottom };
}

export function SheetWithHelperParameterBottomInset() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView contentContainerStyle={styleWithBottomPadding(useSafeAreaInsets().bottom)}>
        <Text />
      </ScrollView>
    </SessionPageSheet>
  );
}

export function SheetWithLocalStyleMapFooter() {
  const insets = useSafeAreaInsets();
  const styles = {
    footer: { paddingBottom: insets.bottom },
  };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView contentContainerStyle={styles.footer}>
        <Text />
      </ScrollView>
    </SessionPageSheet>
  );
}

function repeatedStyleWithBottomPadding(bottom: number) {
  return { paddingBottom: bottom };
}

export function SheetWithRepeatedHelperCalls() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView contentContainerStyle={repeatedStyleWithBottomPadding(0)}>
        <Text />
      </ScrollView>
      <View style={repeatedStyleWithBottomPadding(useSafeAreaInsets().bottom)} />
    </SessionPageSheet>
  );
}

function repeatedLocalBottomValue(bottom: number) {
  const value = bottom;
  return value;
}

export function SheetWithRepeatedLocalBindingHelperCalls() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView style={{ paddingBottom: repeatedLocalBottomValue(0) }}>
        <Text />
      </ScrollView>
      <View style={{ height: repeatedLocalBottomValue(useSafeAreaInsets().bottom) }} />
    </SessionPageSheet>
  );
}

function cyclicBindingsSpacer(bottom: number) {
  const a = b;
  const b = a;
  const o = { p: o.p };
  return (
    <View>
      <Text>{a}</Text>
      <Text>{o.p}</Text>
      <View style={{ height: bottom }} />
    </View>
  );
}

export function SheetWithCyclicBindingsInHelper() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      {cyclicBindingsSpacer(useSafeAreaInsets().bottom)}
    </SessionPageSheet>
  );
}

const MemoFooterBase = () => {
  const insets = useSafeAreaInsets();
  return <View style={{ height: insets.bottom }} />;
};

const MemoFooterWithComparator = memo(MemoFooterBase, () => true);

export function SheetWithMemoIdentifierAndComparator() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <MemoFooterWithComparator />
    </SessionPageSheet>
  );
}

export function ReassignedLocalScrollableHelperDoesNotReport() {
  let Body = () => <ScrollView />;
  Body = () => null;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <Body />
    </SessionPageSheet>
  );
}

function renderWithStyleMap(styles: { footer: Record<string, unknown> }) {
  return (
    <View>
      <ScrollView contentContainerStyle={styles.footer}>
        <Text />
      </ScrollView>
    </View>
  );
}

export function SheetWithHelperParameterStyleMap() {
  const insets = useSafeAreaInsets();
  const styles = {
    footer: { paddingBottom: insets.bottom },
  };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderWithStyleMap(styles)}
    </SessionPageSheet>
  );
}
