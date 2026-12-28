const iso = '2026-01-01T00:00:00Z';

export const parsed = Date.parse(iso); // reported
export const globalParsed = globalThis.Date.parse(iso); // reported
export const bracketParsed = Date['parse'](iso); // reported
export const globalBracketParsed = globalThis.Date['parse'](iso); // reported
export const compared = Date.parse(iso) > Date.now(); // reported
export const aliasedGlobal = globalThis['Date'].parse(iso); // reported

type Session = { updatedAt: string; createdAt: string; scheduledAt?: string | null };
const session: Session = { updatedAt: iso, createdAt: iso };
const recovery = { capturedAt: '2026-01-01' } as const;
const capturedAt = recovery?.capturedAt ?? null;
const derived = session.updatedAt;

export const timestampMember = new Date(session.updatedAt); // reported
export const nestedTimestampMember = new Date(recovery.capturedAt); // reported
export const timestampIdentifier = new Date(capturedAt); // reported
export const stringLiteral = new Date('2026-01-01'); // reported
export const templateLiteral = new Date(`2026-01-02`); // reported
export const fromString = (value: string) => new Date(value); // reported
export const fromUnknown = (value: unknown) => new Date(value); // reported
export const fromTypedVariable = () => {
  const timestamp: string = iso;
  return new Date(timestamp); // reported
};
export const logicalFallback = new Date(session.scheduledAt ?? session.updatedAt); // reported
const chosen = session.scheduledAt != null ? session.scheduledAt : session.createdAt;
export const conditionalFallback = new Date(chosen); // reported
export const derivedTimestamp = new Date(derived); // reported
export const coercedStringTimestamp = new Date(session.updatedAt + ''); // reported
export const appendedSuffixTimestamp = new Date(session.updatedAt + 'T00:00:00Z'); // reported
const coercedTimestamp = session.updatedAt + 0;
export const stringConcatTimestamp = new Date(coercedTimestamp); // reported
export const andRightTimestamp = new Date(Date.now() && session.updatedAt); // reported
