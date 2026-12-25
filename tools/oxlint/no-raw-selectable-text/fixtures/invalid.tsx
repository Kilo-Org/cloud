const enabled = true;

export const a = <Text selectable>raw</Text>; // reported
export const b = <Text selectable={true}>raw</Text>; // reported
export const c = <Text selectable={enabled}>raw</Text>; // reported
export const d = <RNText selectable>raw</RNText>; // reported
export const e = <RNText selectable={enabled}>raw</RNText>; // reported
export const f = <Animated.Text selectable>raw</Animated.Text>; // reported
export const g = <Animated.Text selectable={enabled}>raw</Animated.Text>; // reported
