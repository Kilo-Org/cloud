import { parseTree, type Node, type ParseError } from 'jsonc-parser';
import * as z from 'zod';
import { MAX_PERMISSION_POLICY_RULES } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import {
  NAMED_POLICY_EXECUTION_OSES,
  NamedPolicyV2DocumentSchema,
  parseNamedPolicyV2DocumentJson,
  type NamedPolicyV2Document,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';

export type AgentPermissionsV2Document = Extract<
  NamedPolicyV2Document,
  { kind: 'agent_permissions' }
>['document'];
export type PermissionScope = 'all' | (typeof NAMED_POLICY_EXECUTION_OSES)[number];
export type V2PermissionSet = Omit<AgentPermissionsV2Document, 'by_os'>;
export type V2ShellBlock = NonNullable<V2PermissionSet['shell']>;
export type V2ShellIdentifier = V2ShellBlock['allowed_shells'][number];
export type V2ShellRule = V2ShellBlock['rules'][number];
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const MAX_KILO_CONFIG_BYTES = 256 * 1024;
export const permissionScopes = ['all', ...NAMED_POLICY_EXECUTION_OSES] as const;
export const permissionScopeLabels = {
  all: 'All OS',
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows',
} as const;
export const v2ShellIdentifiers = [
  'bash',
  'powershell',
  'zsh',
] as const satisfies readonly V2ShellIdentifier[];

export function createV2ShellBlock(): V2ShellBlock {
  return { allowed_shells: [...v2ShellIdentifiers], fallback: 'ask', rules: [] };
}

function isDefaultShellBlock(shell: V2ShellBlock | undefined) {
  if (!shell || shell.rules.length || shell.fallback !== 'ask') return false;
  const defaults = createV2ShellBlock().allowed_shells;
  return (
    shell.allowed_shells.length === defaults.length &&
    defaults.every(identifier => shell.allowed_shells.includes(identifier))
  );
}

export function getV2PermissionScope(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): V2PermissionSet {
  if (scope !== 'all') return document.by_os?.[scope] ?? {};
  const { by_os: _byOs, ...common } = document;
  return common;
}

export function getDisplayedV2Shell(
  document: AgentPermissionsV2Document,
  scope: PermissionScope
): V2ShellBlock {
  return getV2PermissionScope(document, scope).shell ?? createV2ShellBlock();
}

export function setV2PermissionScope(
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

export function moveV2ShellRule(
  document: AgentPermissionsV2Document,
  from: PermissionScope,
  to: PermissionScope,
  fromIndex: number,
  toIndex: number
): Result<AgentPermissionsV2Document> {
  if (from === to) return { ok: true, value: document };
  const source = getV2PermissionScope(document, from).shell;
  const rule = source?.rules[fromIndex];
  if (!source || !rule) {
    return { ok: false, error: 'This rule is no longer in the selected OS scope.' };
  }

  const destination = getDisplayedV2Shell(document, to);
  if (destination.rules.length >= MAX_PERMISSION_POLICY_RULES) {
    return {
      ok: false,
      error: `Moving this rule would exceed the permissions limit for ${permissionScopeLabels[to]}.`,
    };
  }

  const destinationRules = [...destination.rules];
  destinationRules.splice(toIndex, 0, rule);
  const nextSource = {
    ...source,
    rules: source.rules.filter((_, index) => index !== fromIndex),
  };
  const nextDestination = { ...destination, rules: destinationRules };
  return {
    ok: true,
    value: setV2Shell(setV2Shell(document, from, nextSource), to, nextDestination),
  };
}

function isPermissionToolKey(key: string) {
  return (
    key.length > 0 && key.length <= 128 && !/[^A-Za-z0-9_.*:-]/.test(key) && key !== '__proto__'
  );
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
  if (duplicate !== null) {
    return { ok: false, error: `Duplicate key "${duplicate}" is not allowed.` };
  }
  return { ok: true, value: root };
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

export function parseKiloPermissions(text: string): Result<V2PermissionSet> {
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
  if (!permission) {
    return { ok: false, error: 'The configuration needs a top-level "permission" section.' };
  }
  if (permission.type !== 'object') {
    return {
      ok: false,
      error:
        'Use named tool rules in "permission". A single action for every tool cannot be imported.',
    };
  }
  if (!permission.children?.length) {
    return { ok: false, error: 'The "permission" section does not contain any rules.' };
  }

  const tools: NonNullable<V2PermissionSet['tools']> = {};
  let shell: V2PermissionSet['shell'];
  for (const property of permission.children) {
    const name = String(property.children?.[0]?.value);
    const value = property.children?.[1];
    if (name.includes('*') || name.includes('?')) {
      return {
        ok: false,
        error: `The tool selector "${name}" cannot be imported. Use exact tool names.`,
      };
    }
    if (!isPermissionToolKey(name)) {
      return { ok: false, error: `Invalid tool name "${name}".` };
    }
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
    const rules: V2ShellRule[] = [];
    for (const patternProperty of value.children) {
      const pattern = String(patternProperty.children?.[0]?.value);
      const action = kiloAction.safeParse(patternProperty.children?.[1]?.value);
      if (!action.success) {
        return {
          ok: false,
          error: `Invalid action for "${name}" pattern "${pattern}". Use allow, ask, or deny.`,
        };
      }
      rules.push({ pattern, action: action.data });
    }
    if (name === 'bash') {
      shell = { allowed_shells: [...v2ShellIdentifiers], fallback: 'ask', rules };
    } else {
      tools[name] = { rules };
    }
  }

  const imported = shell ? { tools, shell } : { tools };
  const validated = validateAgentPermissionsV2(imported);
  return validated.ok ? { ok: true, value: imported } : validated;
}

export function applyKiloPermissionsV2(
  document: AgentPermissionsV2Document,
  scope: PermissionScope,
  imported: V2PermissionSet,
  mode: 'add' | 'replace'
): Result<AgentPermissionsV2Document> {
  const current = getV2PermissionScope(document, scope);
  const currentTools = current.tools ?? {};
  const importedTools = imported.tools ?? {};
  const conflicts = Object.keys(importedTools).filter(name => Object.hasOwn(currentTools, name));
  const hasExistingShell = current.shell !== undefined && !isDefaultShellBlock(current.shell);
  if (
    !conflicts.includes('bash') &&
    ((imported.shell && (hasExistingShell || currentTools.bash)) ||
      (importedTools.bash && hasExistingShell))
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
      ? imported
      : {
          ...current,
          tools: { ...currentTools, ...importedTools },
          shell: imported.shell ?? current.shell,
        };
  const next = setV2PermissionScope(document, scope, nextScope);
  const validated = validateAgentPermissionsV2(next);
  return validated.ok ? { ok: true, value: next } : validated;
}
