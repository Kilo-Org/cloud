import type { CloudflareDeployGrant } from '../policy/schema';

type Grant = Pick<CloudflareDeployGrant, 'scriptTags' | 'allowAllScripts'> &
  Partial<Pick<CloudflareDeployGrant, 'permissionGroups'>>;
type Ok = { ok: true; selectedTags: readonly string[] | undefined };
type Denied = { ok: false; reason: 'script_not_allowed' };
const denied: Denied = { ok: false, reason: 'script_not_allowed' };

export function selectDeployTokenScriptTags(grant: Grant, script: string | undefined): Ok | Denied {
  const { scriptTags } = grant;
  if (script === undefined) {
    if (scriptTags === undefined) return { ok: true, selectedTags: undefined };
    return grant.allowAllScripts === true
      ? { ok: true, selectedTags: Object.values(scriptTags) }
      : denied;
  }
  // The read-only plan always reads both tags. A named mint records an intended change.
  if (grant.permissionGroups?.some(group => group.scope === 'worker')) return denied;
  const tag = scriptTags && Object.hasOwn(scriptTags, script) ? scriptTags[script] : undefined;
  return tag ? { ok: true, selectedTags: [tag] } : denied;
}
