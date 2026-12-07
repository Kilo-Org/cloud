/**
 * Whether a failed staging attempt may delete the object at its key. Only an object this attempt
 * wrote, or the reservation it created while the key was empty, is ours to remove: a replay that
 * adopted a live object's ETag must leave that object for the attempt that owns it.
 */
export function mayReleaseStagedObject(input: {
  ownsStagedObject: boolean;
  createdReservation: boolean;
  currentEtagMatches: boolean;
}): boolean {
  if (input.ownsStagedObject) return true;
  return input.createdReservation && input.currentEtagMatches;
}

