declare const key: string;
declare const index: number;
declare const external: ExternalShape;

const table = {
  ready: 'ok',
  failed: 'error',
} as const satisfies Record<string, string>;

type Lookup = Record<string, string>;
type GatewayModelMap = Record<string, { readonly endpoints: readonly string[] }>;

function ownLookup<V>(dict: Readonly<Record<string, V>>, name: string): V | undefined {
  return Object.hasOwn(dict, name) ? dict[name] : undefined;
}

export const staticString = table['ready'];
export const staticNumber = table[0];
export const helperRead = ownLookup(table, key);

export function guardedByHasOwn(dict: Lookup, name: string) {
  return Object.hasOwn(dict, name) ? dict[name] : undefined;
}

export function guardedByPrototypeHasOwnProperty(dict: GatewayModelMap, name: string) {
  return Object.prototype.hasOwnProperty.call(dict, name) ? dict[name]?.endpoints : undefined;
}

export function guardedByInstanceHasOwnProperty(dict: Lookup, name: string) {
  return dict.hasOwnProperty.call(dict, name) ? dict[name] : undefined;
}

export function guardedByLogicalAnd(dict: Lookup, name: string) {
  return Object.hasOwn(dict, name) && dict[name];
}

export function guardedByLogicalOr(dict: Lookup, name: string) {
  return !Object.hasOwn(dict, name) || dict[name];
}

export function guardedByEarlyReturn(dict: Lookup, name: string) {
  if (!Object.hasOwn(dict, name)) return;
  return dict[name];
}

export function guardedByIf(dict: Lookup, name: string) {
  if (Object.hasOwn(dict, name)) {
    return dict[name];
  }
  return undefined;
}

export function staticAndWriteTargets(dict: Lookup, name: string, value: string) {
  dict[name] = value;
  dict[name]++;
  delete dict[name];
  return dict['ready'];
}

export function arrayRead(items: readonly string[], position: number) {
  return items[position];
}

export function mapAndSetReads(map: Map<string, string>, set: ReadonlySet<string>, name: string) {
  return [map.get(name), set.has(name)];
}

export function unclassifiedRead(value: ExternalShape, name: string) {
  return value[name];
}

export function nonDictionaryRead(value: unknown, name: string) {
  return (value as Record<string, string>)[name];
}

export const externalRead = external[key];

type UserMap = { readonly id: string };
declare const userMap: UserMap;

export function nonDictionaryMapAlias(name: string) {
  return userMap[name];
}

type RecursiveMap = RecursiveMap;
declare const recursiveMap: RecursiveMap;

export function cyclicMapAlias(name: string) {
  return recursiveMap[name];
}

export function destructuredArrayFromObjectLiteral(position: number) {
  const { items } = { items: [1, 2] };
  return items[position];
}

export function wrappedWriteAndDeleteTargets(
  dict: Lookup,
  name: string,
  values: string[],
  object: Record<string, unknown>
) {
  delete dict?.[name];
  for (dict[name] of values) {
    void values;
  }
  for (dict[name] in object) {
    void object;
  }
}
