declare const canSelect: boolean;

export const accepted = [
  <Text>plain</Text>,
  <Text selectable={false}>false</Text>,
  <Text selectable={false as const}>asserted</Text>,
  <Text selectable={false satisfies boolean}>satisfies</Text>,
  <Text selectable={false!}>nonnull</Text>,
  <SelectableText selectable>selectable</SelectableText>,
  <KvRow selectable>wrapper</KvRow>,
  <RowValue selectable={canSelect}>wrapper</RowValue>,
  <MarkdownText selectable>wrapper</MarkdownText>,
  <CodeBlock selectable>wrapper</CodeBlock>,
  <RNText>plain</RNText>,
];
