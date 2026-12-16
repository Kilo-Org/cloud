import { getNodeValue, parseTree, type Node, type ParseError } from 'jsonc-parser';
import * as z from 'zod';
import {
  NamedPolicyDocumentSchema,
  NAMED_POLICY_EXECUTION_OSES,
  NamedPolicyV2DocumentSchema,
  parseNamedPolicyV2DocumentJson,
  type NamedPolicyDocument,
  type NamedPolicyV2Document,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';

export type AgentPermissionsDocument = Extract<
  NamedPolicyDocument,
  { kind: 'agent_permissions' }
>['document'];
export type AgentPermissionsV2Document = Extract<
  NamedPolicyV2Document,
  { kind: 'agent_permissions' }
>['document'];
export type PermissionScope = 'all' | keyof NonNullable<AgentPermissionsDocument['by_os']>;
export const permissionScopes = ['all', ...NAMED_POLICY_EXECUTION_OSES] as const;
export const permissionScopeLabels = {
  all: 'All OS',
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows',
} as const;
type PermissionSet = Omit<AgentPermissionsDocument, 'by_os'>;
export type V2PermissionSet = Omit<AgentPermissionsV2Document, 'by_os'>;
export type V2ShellBlock = NonNullable<V2PermissionSet['shell']>;
export type V2ShellIdentifier = V2ShellBlock['allowed_shells'][number];
type Result<T> = { ok: true; value: T } | { ok: false; error: string };
type ToolRule = NonNullable<PermissionSet['tools']>[string];
type ToolAction = Extract<ToolRule, string>;
export type PatternRule = Extract<ToolRule, object>['rules'][number];
type Shell = keyof NonNullable<PermissionSet['shell']>;
export type ShellProfile = NonNullable<NonNullable<PermissionSet['shell']>[Shell]>;
export type PermissionDraftMetadata = {
  ruleIdentities: WeakMap<PatternRule, PatternRule>;
  implicitShellProfiles: WeakMap<ShellProfile, boolean>;
};
export type PatternTarget = { kind: 'tool'; key: string } | { kind: 'shell'; shell: Shell };

export const MAX_KILO_CONFIG_BYTES = 256 * 1024;
export const v2ShellIdentifiers = [
  'bash',
  'powershell',
  'zsh',
] as const satisfies readonly V2ShellIdentifier[];

export function createV2ShellBlock(): V2ShellBlock {
  return { allowed_shells: [...v2ShellIdentifiers], fallback: 'ask', rules: [] };
}

export function isPermissionToolKey(key: string) {
  return (
    key.length > 0 && key.length <= 128 && !/[^A-Za-z0-9_.*:-]/.test(key) && key !== '__proto__'
  );
}

export function getPermissionScope(
  document: AgentPermissionsDocument,
  scope: PermissionScope
): PermissionSet {
  if (scope !== 'all') return document.by_os?.[scope] ?? {};
  const { by_os: _byOs, ...common } = document;
  return common;
}

export function setPermissionScope(
  document: AgentPermissionsDocument,
  scope: PermissionScope,
  value: PermissionSet
): AgentPermissionsDocument {
  return scope === 'all'
    ? { ...value, by_os: document.by_os }
    : { ...document, by_os: { ...document.by_os, [scope]: value } };
}

export function getV2PermissionScope(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): V2PermissionSet {
  if (scope !== 'all') return document.by_os?.[scope] ?? {};
  const { by_os: _byOs, ...common } = document;
  return common;
}

function setV2PermissionScope(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  value: V2PermissionSet
): AgentPermissionsV2Document {
  if (scope !== 'all') return { ...document, by_os: { ...document.by_os, [scope]: value } };
  return document.by_os ? { ...value, by_os: document.by_os } : value;
}

export function setV2Shell(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  shell: V2ShellBlock | undefined
): AgentPermissionsV2Document {
  const current = getV2PermissionScope(document, scope);
  if (current.shell === undefined && shell === undefined) return document;
  const next = { ...current };
  if (shell) next.shell = shell;
  else delete next.shell;
  if (scope === 'all' || Object.keys(next).length > 0) {
    return setV2PermissionScope(document, scope, next);
  }

  const byOs = { ...document.by_os };
  delete byOs[scope];
  if (Object.keys(byOs).length > 0) return { ...document, by_os: byOs };
  const { by_os: _byOs, ...withoutByOs } = document;
  return withoutByOs;
}

export function toolDefault(value?: ToolRule) {
  return typeof value === 'string' ? value : value?.fallback;
}

export function toolPatterns(value?: ToolRule): PatternRule[] {
  return typeof value === 'object' ? value.rules : [];
}

export function updateToolRules(
  tools: NonNullable<PermissionSet['tools']>,
  key: string,
  rules: PatternRule[],
  fallback?: ToolAction
) {
  const next = { ...tools };
  if (rules.length) next[key] = { rules, fallback };
  else if (fallback) next[key] = fallback;
  else delete next[key];
  return next;
}

export function getPermissionPatterns(scope: PermissionSet, target: PatternTarget): PatternRule[] {
  return target.kind === 'tool'
    ? toolPatterns(scope.tools?.[target.key])
    : (scope.shell?.[target.shell]?.rules ?? []);
}

export function setPermissionPatterns(
  scope: PermissionSet,
  target: PatternTarget,
  rules: PatternRule[],
  shellFallback: 'ask' | 'deny' = 'ask'
): PermissionSet {
  if (target.kind === 'tool') {
    const tools = scope.tools ?? {};
    return {
      ...scope,
      tools: updateToolRules(tools, target.key, rules, toolDefault(tools[target.key])),
    };
  }
  return {
    ...scope,
    shell: {
      ...scope.shell,
      [target.shell]: { fallback: scope.shell?.[target.shell]?.fallback ?? shellFallback, rules },
    },
  };
}

export function movePermissionPattern(
  document: AgentPermissionsDocument,
  from: PermissionScope,
  to: PermissionScope,
  target: PatternTarget,
  fromIndex: number,
  toIndex: number
): Result<AgentPermissionsDocument> {
  if (from === to) return { ok: true, value: document };
  const source = getPermissionScope(document, from);
  const destination = getPermissionScope(document, to);
  const sourceRules = getPermissionPatterns(source, target);
  const destinationRules = getPermissionPatterns(destination, target);
  const rule = sourceRules[fromIndex];
  if (!rule) return { ok: false, error: 'This rule is no longer in the selected OS scope.' };
  const destinationTools = destination.tools ?? {};
  if (
    destinationRules.length >= 100 ||
    (target.kind === 'tool' &&
      !Object.hasOwn(destinationTools, target.key) &&
      Object.keys(destinationTools).length >= 100)
  )
    return {
      ok: false,
      error: `Moving this rule would exceed the permissions limit for ${permissionScopeLabels[to]}.`,
    };

  const nextDestinationRules = [...destinationRules];
  nextDestinationRules.splice(toIndex, 0, rule);
  const nextSource = setPermissionPatterns(
    source,
    target,
    sourceRules.filter((_, index) => index !== fromIndex)
  );
  const shellFallback =
    target.kind === 'shell' ? source.shell?.[target.shell]?.fallback : undefined;
  const nextDestination = setPermissionPatterns(
    destination,
    target,
    nextDestinationRules,
    shellFallback
  );
  return {
    ok: true,
    value: setPermissionScope(setPermissionScope(document, from, nextSource), to, nextDestination),
  };
}

function findDuplicateKey(node: Node): string | null {
  const stack: Node[] = [node];
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    if (current.type === 'object') {
      const seen = new Set<string>();
      for (const property of current.children ?? []) {
        const [key] = property.children ?? [];
        if (!key) continue;
        const name = String(key.value);
        if (seen.has(name)) return name;
        seen.add(name);
        stack.push(...(property.children ?? []).slice(1));
      }
    } else {
      stack.push(...(current.children ?? []));
    }
  }
  return null;
}

function parseObject(text: string, allowComments: boolean): Result<Node> {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    disallowComments: !allowComments,
    allowTrailingComma: allowComments,
    allowEmptyContent: false,
  });
  if (!root) return { ok: false, error: 'Enter a JSON object.' };
  if (errors.length) {
    const first = errors[0];
    return { ok: false, error: `Invalid JSON near offset ${first.offset}.` };
  }
  if (root.type !== 'object') return { ok: false, error: 'The policy must be a JSON object.' };
  const duplicate = findDuplicateKey(root);
  if (duplicate !== null)
    return { ok: false, error: `Duplicate key "${duplicate}" is not allowed.` };
  return { ok: true, value: root };
}

export function validateAgentPermissions(value: unknown): Result<AgentPermissionsDocument> {
  const parsed = NamedPolicyDocumentSchema.safeParse({
    kind: 'agent_permissions',
    document: value,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join('.') || 'document'}: ${issue.message}` };
  }
  if (parsed.data.kind !== 'agent_permissions')
    return { ok: false, error: 'Expected an agent permissions policy.' };
  return { ok: true, value: parsed.data.document };
}

export function validateAgentPermissionsV2(value: unknown): Result<AgentPermissionsV2Document> {
  const parsed = NamedPolicyV2DocumentSchema.safeParse({
    kind: 'agent_permissions',
    document: value,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join('.') || 'document'}: ${issue.message}` };
  }
  if (parsed.data.kind !== 'agent_permissions') {
    return { ok: false, error: 'Expected an agent permissions policy.' };
  }
  return { ok: true, value: parsed.data.document };
}

export function parseAgentPermissions(
  text: string,
  previous?: AgentPermissionsDocument,
  metadata?: PermissionDraftMetadata
): Result<AgentPermissionsDocument> {
  if (!text.trim()) return { ok: false, error: 'Enter a JSON policy document.' };
  try {
    const parsed = parseObject(text, false);
    if (!parsed.ok) return parsed;
    const validated = validateAgentPermissions(getNodeValue(parsed.value));
    if (!validated.ok || !previous) return validated;

    function keepUnchanged<T>(oldValue: T | undefined, newValue: T): T {
      return oldValue !== undefined && JSON.stringify(oldValue) === JSON.stringify(newValue)
        ? oldValue
        : newValue;
    }

    function keepRules<T extends { rules: PatternRule[] }>(before: T, after: T): T {
      const unchanged = keepUnchanged(before, after);
      return unchanged === before
        ? before
        : {
            ...after,
            rules: after.rules.map((rule, index) => {
              const previous = before.rules[index];
              const next = keepUnchanged(previous, rule);
              if (
                metadata &&
                previous &&
                next !== previous &&
                before.rules.length === after.rules.length
              ) {
                metadata.ruleIdentities.set(
                  next,
                  metadata.ruleIdentities.get(previous) ?? previous
                );
              }
              return next;
            }),
          };
    }

    function keepShellProfile(before?: ShellProfile, after?: ShellProfile) {
      if (!before || !after) return after;
      const next = keepRules(before, after);
      const keepEmptyShell = metadata?.implicitShellProfiles.get(before);
      if (keepEmptyShell !== undefined && next.fallback === before.fallback && next.rules.length) {
        metadata?.implicitShellProfiles.set(next, keepEmptyShell);
      }
      return next;
    }

    // The visual editor tracks interleaved rules and temporary shell profiles by identity.
    let document = validated.value;
    for (const os of permissionScopes) {
      if (os !== 'all' && !document.by_os?.[os]) continue;
      const before = getPermissionScope(previous, os);
      const after = getPermissionScope(document, os);
      const tools =
        after.tools &&
        Object.fromEntries(
          Object.entries(after.tools).map(([key, value]) => {
            const oldValue = before.tools?.[key];
            return [
              key,
              typeof oldValue === 'object' && typeof value === 'object'
                ? keepRules(oldValue, value)
                : value,
            ];
          })
        );
      const shell = after.shell && {
        bash: keepShellProfile(before.shell?.bash, after.shell.bash),
        powershell: keepShellProfile(before.shell?.powershell, after.shell.powershell),
      };
      document = setPermissionScope(document, os, { ...after, tools, shell });
    }
    return { ok: true, value: document };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, error: 'The JSON document is nested too deeply.' };
  }
}

export function parseAgentPermissionsV2(text: string): Result<AgentPermissionsV2Document> {
  if (!text.trim()) return { ok: false, error: 'Enter a JSON policy document.' };
  const parsed = parseNamedPolicyV2DocumentJson('agent_permissions', text);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join('.') || 'document'}: ${issue.message}` };
  }
  if (parsed.data.kind !== 'agent_permissions') {
    return { ok: false, error: 'Expected an agent permissions policy.' };
  }
  return { ok: true, value: parsed.data.document };
}

const kiloAction = z.enum(['allow', 'ask', 'deny']);

export function parseKiloPermissions(text: string): Result<PermissionSet> {
  let parsed: ReturnType<typeof parseObject>;
  try {
    parsed = parseObject(text.replace(/^\uFEFF/, ''), true);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, error: 'The JSON document is nested too deeply.' };
  }
  if (!parsed.ok) return parsed;
  const permission = parsed.value.children?.find(
    property => property.children?.[0]?.value === 'permission'
  )?.children?.[1];
  if (!permission)
    return { ok: false, error: 'The configuration needs a top-level "permission" section.' };
  if (permission.type !== 'object')
    return {
      ok: false,
      error:
        'Use named tool rules in "permission". A single action for every tool cannot be imported.',
    };
  if (!permission.children?.length)
    return { ok: false, error: 'The "permission" section does not contain any rules.' };

  const tools: NonNullable<PermissionSet['tools']> = {};
  let shell: PermissionSet['shell'];
  for (const property of permission.children) {
    const name = String(property.children?.[0]?.value);
    const value = property.children?.[1];
    if (name.includes('*') || name.includes('?')) {
      return {
        ok: false,
        error: `The tool selector "${name}" cannot be imported. Use exact tool names.`,
      };
    }
    if (!isPermissionToolKey(name)) return { ok: false, error: `Invalid tool name "${name}".` };
    const action = kiloAction.safeParse(value?.value);
    if (action.success) {
      tools[name] = action.data;
      continue;
    }
    if (value?.type !== 'object' || !value.children?.length) {
      return {
        ok: false,
        error: `"${name}" needs an allow, ask, or deny action, or a nonempty pattern map.`,
      };
    }
    const rules = [];
    for (const patternProperty of value.children) {
      const pattern = String(patternProperty.children?.[0]?.value);
      const action = kiloAction.safeParse(patternProperty.children?.[1]?.value);
      if (!action.success)
        return {
          ok: false,
          error: `Invalid action for "${name}" pattern "${pattern}". Use allow, ask, or deny.`,
        };
      rules.push({ pattern, action: action.data });
    }
    if (name === 'bash') shell = { bash: { rules, fallback: 'ask' } };
    else tools[name] = { rules };
  }
  return validateAgentPermissions(shell ? { tools, shell } : { tools });
}

export function applyKiloPermissions(
  document: AgentPermissionsDocument,
  scope: PermissionScope,
  imported: PermissionSet,
  mode: 'add' | 'replace'
): Result<AgentPermissionsDocument> {
  const current = getPermissionScope(document, scope);
  const currentTools = current.tools ?? {};
  const importedTools = imported.tools ?? {};
  const conflicts = Object.keys(importedTools).filter(name => Object.hasOwn(currentTools, name));
  if (
    !conflicts.includes('bash') &&
    ((imported.shell?.bash && (current.shell?.bash || currentTools.bash)) ||
      (importedTools.bash && current.shell?.bash))
  ) {
    conflicts.push('bash');
  }
  if (mode === 'add' && conflicts.length)
    return {
      ok: false,
      error: `Rules already exist for ${conflicts.join(', ')}. Use Replace or merge those rules in Raw JSON.`,
    };
  const next = setPermissionScope(
    document,
    scope,
    mode === 'replace'
      ? imported
      : {
          ...current,
          tools: { ...currentTools, ...importedTools },
          shell: imported.shell ? { ...current.shell, ...imported.shell } : current.shell,
        }
  );
  const validated = validateAgentPermissions(next);
  // Rule identity preserves the visual order of rows across different OS scopes.
  return validated.ok ? { ok: true, value: next } : validated;
}

function convertKiloPermissionsToV2(imported: PermissionSet): V2PermissionSet {
  const { shell, ...permissionSet } = imported;
  return shell?.bash
    ? {
        ...permissionSet,
        shell: {
          allowed_shells: [...v2ShellIdentifiers],
          fallback: shell.bash.fallback,
          rules: shell.bash.rules,
        },
      }
    : permissionSet;
}

export function applyKiloPermissionsV2(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  imported: PermissionSet,
  mode: 'add' | 'replace'
): Result<AgentPermissionsV2Document> {
  const current = getV2PermissionScope(document, scope);
  const converted = convertKiloPermissionsToV2(imported);
  const currentTools = current.tools ?? {};
  const importedTools = converted.tools ?? {};
  const conflicts = Object.keys(importedTools).filter(name => Object.hasOwn(currentTools, name));
  if (
    !conflicts.includes('bash') &&
    ((converted.shell && (current.shell || currentTools.bash)) ||
      (importedTools.bash && current.shell))
  ) {
    conflicts.push('bash');
  }
  if (mode === 'add' && conflicts.length) {
    return {
      ok: false,
      error: `Rules already exist for ${conflicts.join(', ')}. Use Replace or merge those rules in Raw JSON.`,
    };
  }

  const nextScope =
    mode === 'replace'
      ? converted
      : {
          ...current,
          tools: { ...currentTools, ...importedTools },
          shell: converted.shell ?? current.shell,
        };
  const next = setV2PermissionScope(document, scope, nextScope);
  const validated = validateAgentPermissionsV2(next);
  return validated.ok ? { ok: true, value: next } : validated;
}
