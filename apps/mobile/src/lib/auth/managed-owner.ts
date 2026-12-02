export type ManagedAuthOwner =
  | { kind: 'unresolved' }
  | { kind: 'signedOut' }
  | { kind: 'account'; userId: string; epoch: number };

let owner: ManagedAuthOwner = { kind: 'unresolved' };
const listeners = new Set<() => void>();

export function getManagedAuthOwner(): ManagedAuthOwner {
  return owner;
}

export function setManagedAuthOwner(next: ManagedAuthOwner): void {
  if (
    owner.kind === next.kind &&
    (owner.kind !== 'account' ||
      (next.kind === 'account' && owner.userId === next.userId && owner.epoch === next.epoch))
  ) {
    return;
  }
  owner = next;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeManagedAuthOwner(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
