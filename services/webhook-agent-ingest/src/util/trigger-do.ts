/** Format a trigger Durable Object key as `${namespace}/${triggerId}`. */
export function buildTriggerDOKey(namespace: string, triggerId: string): string {
  return `${namespace}/${triggerId}`;
}

/** Resolve the trigger Durable Object stub for an already-formatted DO key. */
export function getTriggerDOStub(env: Env, doKey: string) {
  return env.TRIGGER_DO.get(env.TRIGGER_DO.idFromName(doKey));
}

/** Resolve the trigger Durable Object stub for a trigger namespace and id. */
export function getTriggerDOStubForTrigger(env: Env, namespace: string, triggerId: string) {
  return getTriggerDOStub(env, buildTriggerDOKey(namespace, triggerId));
}
