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

export function DestructuredBottomNeverRendered() {
  const { bottom } = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
      <View style={{ height: 16 }} />
    </SessionPageSheet>
  );
}

export function BottomOnlyOnOutsideChrome() {
  const insets = useSafeAreaInsets();
  return (
    <View>
      <View style={{ height: insets.bottom }} />
      <SessionPageSheet visible onClose={() => {}}>
        {<ScrollView /> /* reported */}
      </SessionPageSheet>
    </View>
  );
}

export function DetailBottomPaddingOnlyOnOutsideChrome() {
  const bottomPadding = useDetailScreenBottomPadding();
  return (
    <View style={{ paddingBottom: bottomPadding }}>
      <SessionPageSheet visible onClose={() => {}}>
        {<ScrollView /> /* reported */}
      </SessionPageSheet>
    </View>
  );
}

export function InnerSheetDoesNotBorrowOuterSpacer() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ScrollView>
        <Text />
      </ScrollView>
      <View style={{ height: insets.bottom }} />
      <SessionPageSheet visible onClose={() => {}}>
        {<ScrollView /> /* reported */}
      </SessionPageSheet>
    </SessionPageSheet>
  );
}

function LocalSheetScrollable() {
  return <View>{<ScrollView /> /* reported */}</View>;
}

function LocalSheetContent() {
  return (
    <View>
      {<Animated.ScrollView /> /* reported */}
      <LocalSheetScrollable />
    </View>
  );
}

export function HelperRenderedScrollablesNeedSpacer() {
  return (
    <Sheet visible snapPoints={['100%']} onClose={() => {}}>
      <LocalSheetContent />
    </Sheet>
  );
}

export function RenderHelperCallNeedsSpacer() {
  const renderBody = () => <View>{<FlatList /> /* reported */}</View>;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderBody()}
    </SessionPageSheet>
  );
}

export const AnonymousMemoMissingSpacer = memo(() => (
  <SessionPageSheet visible onClose={() => {}}>
    {['a'].map(item => (
      <View key={item}>{<ScrollView /> /* reported */}</View>
    ))}
  </SessionPageSheet>
));

export function BottomOnlyInSheetCallbackAttribute() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => handleBottom(insets.bottom)}>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyInChildEventCallback() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <Pressable onPress={() => handleBottom(insets.bottom)}>
        <Text />
      </Pressable>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyInEventHandlerJsxArgument() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <Pressable onPress={() => showToast(<View style={{ height: insets.bottom }} />)}>
        <Text />
      </Pressable>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function DestructuredBottomOnlyInCallback() {
  const { bottom } = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => handleBottom(bottom)}>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BooleanGuardBindingDoesNotClearSheet() {
  const insets = useSafeAreaInsets();
  const hasInset = insets.bottom > 0;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {hasInset && <View style={{ height: 8 }} />}
      {<ScrollView style={{ paddingBottom: hasInset ? 8 : 0 }} /> /* reported */}
    </SessionPageSheet>
  );
}

export function InlineComparisonIsNotClearance() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView style={{ paddingBottom: insets.bottom > 0 ? 8 : 0 }} /> /* reported */}
    </SessionPageSheet>
  );
}

const shadowSnapPoints = ['100%'];

export function ShadowedAliasStillResolves() {
  const alias = shadowSnapPoints;
  {
    const shadowSnapPoints = alias;
    return (
      <Sheet visible snapPoints={shadowSnapPoints} onClose={() => {}}>
        {<ScrollView /> /* reported */}
      </Sheet>
    );
  }
}

export function BottomOnlyInCallbackDependencyArray() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet
      visible
      onClose={useCallback(() => handleBottom(insets.bottom), [insets.bottom])}
    >
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyInAccessibilityLabel() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <Pressable accessibilityLabel={String(insets.bottom)}>
        <Text />
      </Pressable>
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyInTestId() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <View testID={`sheet-${insets.bottom}`} />
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyInMemoDependencyArray() {
  const insets = useSafeAreaInsets();
  const contentStyle = useMemo(() => ({ paddingBottom: 16 }), [insets.bottom]);
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView contentContainerStyle={contentStyle} /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyReturnedFromLayoutCallbackArgument() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView contentContainerStyle={registerStyle(() => insets.bottom)} /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomOnlyReturnedFromUseCallbackInLayoutProp() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <View footerContent={useCallback(() => insets.bottom, [insets.bottom])} />
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

const MemoScrollableBody = memo(() => <View>{<ScrollView /> /* reported */}</View>);

export function MemoWrappedLocalHelperNeedsSpacer() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <MemoScrollableBody />
    </SessionPageSheet>
  );
}

const ForwardRefScrollableBody = forwardRef((props, ref) => (
  <View>{<ScrollView ref={ref} /> /* reported */}</View>
));

export function ForwardRefWrappedLocalHelperNeedsSpacer() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      <ForwardRefScrollableBody />
    </SessionPageSheet>
  );
}

export function UseCallbackLocalHelperNeedsSpacer() {
  const renderBody = useCallback(() => <View>{<FlatList /> /* reported */}</View>, []);
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderBody()}
    </SessionPageSheet>
  );
}

export function ReassignedBottomSpacerDoesNotClearSheet() {
  let spacer = useSafeAreaInsets().bottom;
  spacer = 0;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
      <View style={{ height: spacer }} />
    </SessionPageSheet>
  );
}

export function BottomInsetOnlyInPaddingTopStyle() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView style={{ paddingTop: insets.bottom }} /> /* reported */}
    </SessionPageSheet>
  );
}

export function BottomInsetOnlyInWidthStyle() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView style={{ width: insets.bottom }} /> /* reported */}
    </SessionPageSheet>
  );
}

function renderContent(child: unknown) {
  return <View>{child}</View>;
}

export function RenderHelperArgumentScrollableNeedsSpacer() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderContent(<ScrollView /> /* reported */)}
    </SessionPageSheet>
  );
}

function styleWithTopPadding(bottom: number) {
  return { paddingTop: bottom };
}

export function HelperParameterPaddingTopDoesNotClearSheet() {
  const contentStyle = styleWithTopPadding(useSafeAreaInsets().bottom);
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView contentContainerStyle={contentStyle} /> /* reported */}
    </SessionPageSheet>
  );
}

export function SheetWithStyleMapPaddingTopStillNeedsSpacer() {
  const insets = useSafeAreaInsets();
  const styles = {
    footer: { paddingTop: insets.bottom },
  };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView contentContainerStyle={styles.footer} /> /* reported */}
    </SessionPageSheet>
  );
}

function cyclicBindingsContent(bottom: number) {
  const a = b;
  const b = a;
  const o = { p: o.p };
  return (
    <View>
      <Text>{a}</Text>
      <Text>{o.p}</Text>
      <Text style={{ paddingTop: bottom }}>content</Text>
    </View>
  );
}

export function SheetWithCyclicBindingsAndNoSpacer() {
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
      {cyclicBindingsContent(useSafeAreaInsets().bottom)}
    </SessionPageSheet>
  );
}

export function NonLayoutSpreadObjectDoesNotClearSheet() {
  const insets = useSafeAreaInsets();
  const meta = { clearance: insets.bottom };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView {...{ bottom: insets.bottom }} /> /* reported */}
      {<ScrollView {...meta} /> /* reported */}
    </SessionPageSheet>
  );
}

function consumeStyleArgument(value: unknown) {
  return value === null ? <Text /> : null;
}

export function HelperObjectArgumentDoesNotClearSheet() {
  const insets = useSafeAreaInsets();
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {consumeStyleArgument({ height: insets.bottom })}
      {<ScrollView /> /* reported */}
    </SessionPageSheet>
  );
}

export function ReassignedLocalSpacerHelperDoesNotClearSheet() {
  let Footer = () => <View style={{ height: useSafeAreaInsets().bottom }} />;
  Footer = () => null;
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {<ScrollView /> /* reported */}
      <Footer />
    </SessionPageSheet>
  );
}

function renderMapStyle(styles: { footer: Record<string, unknown> }) {
  return <View>{<ScrollView contentContainerStyle={styles.footer} /> /* reported */}</View>;
}

export function HelperParameterStyleMapPaddingTopDoesNotClearSheet() {
  const insets = useSafeAreaInsets();
  const styles = { footer: { paddingTop: insets.bottom } };
  return (
    <SessionPageSheet visible onClose={() => {}}>
      {renderMapStyle(styles)}
    </SessionPageSheet>
  );
}
