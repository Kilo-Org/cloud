const enabled = true;
const props = { selectable: true };

export const a = <Text>plain</Text>;
export const b = <Text selectable={false}>explicitly off</Text>;
export const c = <RNText selectable={false}>explicitly off</RNText>;
export const d = <Animated.Text selectable={false}>explicitly off</Animated.Text>;
export const e = <SelectableText>canonical</SelectableText>;
export const f = <KvRow selectable value="row" />;
export const g = <RowValue selectable={enabled} />;
export const h = <Animated.View selectable />;
export const i = <Text {...props}>spread</Text>;
export const j = <Text selectable={false as const}>explicitly off with assertion</Text>;
export const k = <RNText selectable={false}>explicitly off plain literal</RNText>;
export const l = (
  <Animated.Text selectable={false satisfies boolean}>explicitly off satisfies</Animated.Text>
);
export const m = <Text selectable={false!}>explicitly off non-null</Text>;
