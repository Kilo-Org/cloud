import { addMonths } from 'date-fns';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/latest-model-aliases';

/** The catalog fields the name markers read. */
export type RetirementNoteModel = Readonly<{
  id: string;
  name: string;
  created: number;
  expiration_date?: string | null;
}>;

/** A model created within the last week. A `~` latest alias only points at another entry. */
function isNewModel(model: RetirementNoteModel, now: number): boolean {
  if (isLatestAliasId(model.id)) return false;
  const ageDays = (now / 1_000 - model.created) / (24 * 3600);
  return ageDays >= 0 && ageDays < 7;
}

/** The model's retirement date, when it is close enough to be announced. */
function upcomingRetirement(model: RetirementNoteModel, now: number): Date | undefined {
  if (!model.expiration_date) return undefined;
  const expirationDate = new Date(model.expiration_date);
  if (!Number.isFinite(expirationDate.getTime())) return undefined;
  return expirationDate <= addMonths(now, 1) ? expirationDate : undefined;
}

/** The marker an entry's name carries, decided by `nameMarkerFor`. */
export type NameMarker = 'states-a-fact' | 'new' | 'retirement';

/**
 * Which marker a catalog entry's name carries: a name that already states a fact in parentheses
 * keeps it and carries no other marker, an entry created in the last week that is not about to
 * retire carries `(new)`, and every other entry is the one a retirement date may mark.
 */
export function nameMarkerFor(model: RetirementNoteModel, nowMs: number = Date.now()): NameMarker {
  if (model.name.endsWith(')')) return 'states-a-fact';
  if (isNewModel(model, nowMs) && !upcomingRetirement(model, nowMs)) return 'new';
  return 'retirement';
}

/**
 * The date a catalog entry retires, as the parsed UTC day in `yyyy-MM-dd`, or `undefined` when the
 * note does not apply. Every client receives that shape, so an `expiration_date` that carries a
 * time still reaches them as its UTC day.
 *
 * Only the `retirement` branch of `nameMarkerFor` is dated; an entry whose name states a fact or
 * that reads as new carries no date, so `retires_on` needs no ordering of its own on a client.
 */
export function retirementDate(
  model: RetirementNoteModel,
  now: Date = new Date()
): string | undefined {
  if (nameMarkerFor(model, now.getTime()) !== 'retirement') return undefined;
  return upcomingRetirement(model, now.getTime())?.toISOString().slice(0, 10);
}

export { modelNameWithRetirement, retirementNoteSuffix } from '@kilocode/app-shared/model-variants';
