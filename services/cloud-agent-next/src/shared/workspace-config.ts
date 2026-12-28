import {
  RUNTIME_PROFILE_FIELDS,
  WORKSPACE_CONFIG_FIELDS,
  WORKSPACE_ENV_FIELDS,
  type AttachmentSpec,
  type ControlPlaneRouteSpec,
  type WorkspaceConfig,
} from './control-plane-protocol.js';

export function workspaceConfigRuntimeKey(
  spec: Pick<ControlPlaneRouteSpec, 'sessionId' | 'directory' | 'runtimeIsolation'>
): string {
  return spec.runtimeIsolation === 'per-session' ? spec.sessionId : spec.directory;
}

type RuntimeProfileFields = Pick<ControlPlaneRouteSpec, (typeof RUNTIME_PROFILE_FIELDS)[number]>;
type WorkspaceConfigInput = Pick<
  ControlPlaneRouteSpec,
  (typeof WORKSPACE_ENV_FIELDS)[number] | (typeof RUNTIME_PROFILE_FIELDS)[number]
>;

// These two fields have always been omitted when falsy, so a `false` flag or
// empty provider never materializes into a projected payload.
const FALSY_OMITTED_FIELDS: ReadonlySet<string> = new Set([
  'webSearchDisabled',
  'webSearchProvider',
]);

function presentFields<T extends object, K extends keyof T>(
  source: T,
  fields: readonly K[]
): Partial<Pick<T, K>> {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    const value = source[field];
    if (value === undefined) continue;
    if (FALSY_OMITTED_FIELDS.has(field as string) && !value) continue;
    result[field as string] = value;
  }
  return result as Partial<Pick<T, K>>;
}

export function projectRuntimeProfileFields(spec: RuntimeProfileFields): RuntimeProfileFields {
  return presentFields(spec, RUNTIME_PROFILE_FIELDS);
}

export function workspaceConfigFromSpec(
  spec: WorkspaceConfigInput,
  mcp: WorkspaceConfig['mcp']
): WorkspaceConfig {
  return {
    ...(mcp === undefined ? {} : { mcp }),
    ...presentFields(spec, WORKSPACE_ENV_FIELDS),
    ...presentFields(spec, RUNTIME_PROFILE_FIELDS),
  };
}

export function attachmentSpecFromRouteSpec(spec: ControlPlaneRouteSpec): AttachmentSpec {
  const attachment: Record<string, unknown> = { ...spec };
  for (const field of WORKSPACE_CONFIG_FIELDS) delete attachment[field];
  return attachment as AttachmentSpec;
}
