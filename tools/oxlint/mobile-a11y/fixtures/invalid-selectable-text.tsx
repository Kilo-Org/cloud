export const InvalidSelectableText = () => (
  <View>
    {/* reported */}
    <Text selectable>shorthand</Text>
    {/* reported */}
    <Text selectable={true}>explicit true</Text>
    {/* reported */}
    <Text selectable={isSelectable}>expression</Text>
    {/* reported */}
    <Text selectable="false">string literal</Text>
  </View>
);
