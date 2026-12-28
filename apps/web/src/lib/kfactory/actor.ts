export type KFactoryWriteIdentity = {
  ownerId: string;
  actorUserId?: string;
};

// Runtime admission always supplies the authenticated actor separately. Direct
// low-level callers may omit it for personal fixtures, but an organization
// workspace must never fall back to using its owner id as the acting user.
export function resolveKFactoryActorUserId(input: KFactoryWriteIdentity): string {
  if (input.actorUserId !== undefined) {
    if (input.actorUserId.length === 0) throw new Error('KFactory actor is invalid');
    return input.actorUserId;
  }
  if (input.ownerId.startsWith('org:')) {
    throw new Error('KFactory organization writes require an actor user id');
  }
  return input.ownerId;
}
