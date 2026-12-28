import { isSafeSandboxId } from '@kilocode/session-ingest-contracts';
import type { SandboxControlV2 } from '../control-plane/sandbox/sandbox-do.js';
import type { Env } from '../types.js';

export function isSandboxControlId(value: string): boolean {
  return isSafeSandboxId(value);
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
