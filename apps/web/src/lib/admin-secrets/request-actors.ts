/**
 * Resolves the UTS subjects on a production secret-change request to the
 * people behind them. The BFF looks subjects up in `kilocode_users` (whose
 * `id` is the UTS subject); this module only collects, maps, and formats.
 */

export type SecretRequestActor = { email: string; name: string };
export type SecretRequestActors = Record<string, SecretRequestActor>;

export type SecretRequestActorSubs = {
  requesterSub: string;
  approver1Sub: string | null;
  approver2Sub: string | null;
  rejectedBySub?: string | null;
};

/** Every distinct non-empty subject across the requests, first-seen order. */
export function collectRequestActorSubs(requests: readonly SecretRequestActorSubs[]): string[] {
  const seen = new Set<string>();
  for (const request of requests) {
    for (const sub of [
      request.requesterSub,
      request.approver1Sub,
      request.approver2Sub,
      request.rejectedBySub,
    ]) {
      if (sub !== null && sub !== undefined && sub !== '') seen.add(sub);
    }
  }
  return [...seen];
}

/** The approvers of one request, deduplicated, in approval order. */
export function approverSubs(request: SecretRequestActorSubs): string[] {
  const subs: string[] = [];
  for (const sub of [request.approver1Sub, request.approver2Sub]) {
    if (sub !== null && sub !== '' && !subs.includes(sub)) subs.push(sub);
  }
  return subs;
}

export function actorsFromRows(
  rows: readonly { id: string; email: string | null; name: string | null }[]
): SecretRequestActors {
  const actors: SecretRequestActors = {};
  for (const row of rows) {
    actors[row.id] = { email: row.email ?? '', name: row.name ?? '' };
  }
  return actors;
}

/** `Name (email)` when both differ, else the email, else the raw subject. */
export function formatSecretActor(sub: string, actors: SecretRequestActors): string {
  if (!Object.hasOwn(actors, sub)) return sub;
  const actor = actors[sub];
  if (actor === undefined) return sub;
  const name = actor.name.trim();
  const email = actor.email.trim();
  if (name !== '' && email !== '' && name !== email) return `${name} (${email})`;
  if (email !== '') return email;
  if (name !== '') return name;
  return sub;
}

/** `Requested by … · Approved by …` fragments for one request row. */
export function formatRequestActors(
  request: SecretRequestActorSubs,
  actors: SecretRequestActors
): string {
  const requester = `Requested by ${formatSecretActor(request.requesterSub, actors)}`;
  const approvers = approverSubs(request);
  if (approvers.length === 0) return requester;
  const approvedBy = approvers.map(sub => formatSecretActor(sub, actors)).join(', ');
  return `${requester} · Approved by ${approvedBy}`;
}
