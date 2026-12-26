const iso = '2026-01-01T00:00:00Z';

export const parsed = Date.parse(iso); // reported
export const globalParsed = globalThis.Date.parse(iso); // reported
export const bracketParsed = Date['parse'](iso); // reported
export const globalBracketParsed = globalThis.Date['parse'](iso); // reported
export const compared = Date.parse(iso) > Date.now(); // reported
export const aliasedGlobal = globalThis['Date'].parse(iso); // reported

declare const props: { updatedAt: string | null };
declare const snapshot: { capturedAt: string };
declare const nextTimestamp: string;

export const u = new Date(props.updatedAt); // reported require-parse-timestamp
export const g = new globalThis.Date(snapshot.capturedAt); // reported require-parse-timestamp
export const fromString = (value: string) => new Date(value); // reported require-parse-timestamp
export const fromUnknown = (value: unknown) => new Date(value); // reported require-parse-timestamp
export const t = new Date(nextTimestamp); // reported require-parse-timestamp
export const d = new Date('2026-09-26'); // reported require-parse-timestamp
export const p = new Date('2026-03-16 15:21:40.957+00'); // reported require-parse-timestamp
export const w = new Date(`${nextTimestamp} 15:21:40`); // reported require-parse-timestamp

export const destructuredPlain = (props: { updatedAt: string }) => {
  const { updatedAt } = props;
  return new Date(updatedAt); // reported require-parse-timestamp
};
export const destructuredAlias = (props: { updatedAt: string }) => {
  const { updatedAt: value } = props;
  return new Date(value); // reported require-parse-timestamp
};
export const destructuredTimestampParam = ({ updatedAt }: { updatedAt: string }) =>
  new Date(updatedAt); // reported require-parse-timestamp

let at = Date.now();
at = nextTimestamp;
export const mutated = new Date(at); // reported require-parse-timestamp

export const wrappedString = new Date(String(props.updatedAt)); // reported require-parse-timestamp
export const wrappedTrim = new Date(props.updatedAt.trim()); // reported require-parse-timestamp
export const wrappedReplace = new Date(props.updatedAt.replace(' ', 'T')); // reported require-parse-timestamp
export const wrappedToString = new Date(props.updatedAt.toString()); // reported require-parse-timestamp
declare const readTime: () => string;
export const wrappedHelper = new Date(readTime()); // reported require-parse-timestamp
function readUpdated() {
  return props.updatedAt;
}
export const unannotatedHelper = new Date(readUpdated()); // reported require-parse-timestamp
declare const clock: { format: (value: string) => string };
export const wrappedMemberArgument = new Date(clock.format(props.updatedAt)); // reported require-parse-timestamp
export const awaited = async () => new Date(await readTime()); // reported require-parse-timestamp
export const sequence = new Date((0, props.updatedAt)); // reported require-parse-timestamp
export const assignment = () => {
  let value = '';
  return new Date((value = props.updatedAt)); // reported require-parse-timestamp
};

export const nestedDestructured = () => {
  const {
    outer: { updatedAt },
  } = {
    updatedAt: Date.now(),
    outer: { updatedAt: nextTimestamp },
  };
  return new Date(updatedAt); // reported require-parse-timestamp
};
export const duplicateObjectLiteral = () => {
  const { updatedAt } = { updatedAt: Date.now(), updatedAt: nextTimestamp };
  return new Date(updatedAt); // reported require-parse-timestamp
};
export const spreadOverridesObjectLiteral = () => {
  const { updatedAt } = { updatedAt: Date.now(), ...{ updatedAt: nextTimestamp } };
  return new Date(updatedAt); // reported require-parse-timestamp
};
export const getterObjectLiteral = () => {
  const { updatedAt } = {
    get updatedAt() {
      return nextTimestamp;
    },
  };
  return new Date(updatedAt); // reported require-parse-timestamp
};
export const aliasedLocalName = (value: { raw: string }) => {
  const { raw: updatedAt } = value;
  return new Date(updatedAt); // reported require-parse-timestamp
};
let unstableCallable: () => number = () => Date.now();
unstableCallable = readTime;
export const reassignedCallable = () => new Date(unstableCallable()); // reported require-parse-timestamp
