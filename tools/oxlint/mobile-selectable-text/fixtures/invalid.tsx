declare const canSelect: boolean;
declare const value: string;

export const flagged = [
  <Text selectable>{value}</Text>, // reported
  <Text selectable={true}>{value}</Text>, // reported
  <Text selectable={canSelect}>{value}</Text>, // reported
  <Text selectable={canSelect ? false : true}>{value}</Text>, // reported
  <Text selectable={undefined}>{value}</Text>, // reported
  <Text selectable={true as boolean}>{value}</Text>, // reported
  <Text selectable="false">{value}</Text>, // reported
  <RNText selectable>{value}</RNText>, // reported
  <RNText selectable={canSelect}>{value}</RNText>, // reported
  <RNText selectable={value ? false : canSelect}>{value}</RNText>, // reported
  <Text selectable={canSelect ? (value ? false : true) : false}>{value}</Text>, // reported
];
