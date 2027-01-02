declare const key: string;

export type Lookup = Record<string, string>;

export const table = {
  ready: 'ok',
  failed: 'error',
} as const satisfies Record<string, string>;

export const literalRead = table[key]; // reported

export function byRecord(dict: Record<string, string>) {
  return dict[key]; // reported
}

export function byAlias(dict: Lookup) {
  return dict[key]; // reported
}

export function byIndexSignature(dict: { [key: string]: string }) {
  return dict[key]; // reported
}

export function byModelMap(models: GatewayModelMap) {
  return models[key]?.endpoints; // reported
}

export function byChainedRead(dict: Record<string, { readonly count: number }>) {
  return dict[key].count; // reported
}

export const directLiteralRead = { value: 1 }[key]; // reported

export function exportedRead(dict: Readonly<Record<string, string>>) {
  return dict[key]; // reported
}

export function byDestructuredProperty(params: { models: GatewayModelMap; previous: Lookup }) {
  const { previous, models } = params;
  const model = models[key]; // reported
  return [model, previous[key]]; // reported
}
