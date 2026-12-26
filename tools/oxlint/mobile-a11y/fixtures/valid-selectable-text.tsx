export const ValidSelectableText = () => (
  <View>
    <Text>plain</Text>
    <Text selectable={false}>explicit false</Text>
    <SelectableText selectable>shared component</SelectableText>
    <View selectable />
  </View>
);
