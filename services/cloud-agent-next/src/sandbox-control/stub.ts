import type { SandboxControlV2 } from '../control-plane/sandbox/sandbox-do.js';
import type { Env } from '../types.js';

export const SANDBOX_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

export function isSandboxControlId(value: string): boolean {
  return SANDBOX_ID_PATTERN.test(value);
}

export function getSandboxControlStub(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
  sandboxId: string,
  options?: DurableObjectNamespaceGetDurableObjectOptions
): DurableObjectStub<SandboxControlV2> {
  return options
    ? env.SANDBOX_CONTROL.getByName(sandboxId, options)
    : env.SANDBOX_CONTROL.getByName(sandboxId);
}
