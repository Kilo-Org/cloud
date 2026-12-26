import { SSH_AUTH_METHODS, type SshAuthMethod } from '@kilocode/app-shared/analytics';
import { hostInputSchema, type SshHost, type SshHostInput } from './hosts';

export type { SshAuthMethod };

export type HostFormField =
  | 'label'
  | 'hostname'
  | 'port'
  | 'username'
  | 'password'
  | 'keyId'
  | 'jumpHostId'
  | 'tmuxSessionName';

/** What a field says when its value is refused. */
export type HostFormErrorKind = 'required' | 'invalidPort' | 'invalidCharacters';

export type HostFormIssue = Readonly<{ field: HostFormField; kind: HostFormErrorKind }>;

export type HostAuthMethodOption = Readonly<{ value: SshAuthMethod; label: string }>;

const AUTH_METHOD_LABEL_KEYS = {
  password: 'ssh.editor.password',
  key: 'ssh.editor.key',
  keyboard_interactive: 'ssh.editor.interactive',
} satisfies Record<SshAuthMethod, string>;

/** The auth method choices, in the canonical order, each with its label. */
export function hostAuthMethodOptions(t: (key: string) => string): HostAuthMethodOption[] {
  return SSH_AUTH_METHODS.map(value => ({
    value,
    label: t(AUTH_METHOD_LABEL_KEYS[value]),
  }));
}

const FORM_FIELDS: readonly HostFormField[] = [
  'label',
  'hostname',
  'port',
  'username',
  'password',
  'keyId',
  'jumpHostId',
  'tmuxSessionName',
];

export type HostFormValues = Readonly<{
  label: string;
  hostname: string;
  portText: string;
  username: string;
  authMethod: SshAuthMethod;
  password: string;
  savePassword: boolean;
  keyId: string | null;
  jumpHostId: string | null;
  tmuxAttach: boolean;
  tmuxSessionName: string;
}>;

/**
 * The host record the form's values describe. The password is kept only when
 * password authentication is chosen and the person asked to save it, and the
 * key only when key authentication is chosen, so switching the method cannot
 * leave a secret behind on a host that no longer uses it.
 */
export function toHostInput(values: HostFormValues): SshHostInput {
  const portText = values.portText.trim();
  return {
    label: values.label.trim(),
    hostname: values.hostname.trim(),
    port: /^\d+$/.test(portText) ? Number(portText) : Number.NaN,
    username: values.username.trim(),
    authMethod: values.authMethod,
    password: values.authMethod === 'password' && values.savePassword ? values.password : null,
    keyId: values.authMethod === 'key' ? values.keyId : null,
    jumpHostId: values.jumpHostId,
    tmuxAttach: values.tmuxAttach,
    tmuxSessionName: values.tmuxAttach ? values.tmuxSessionName.trim() || null : null,
  };
}

/** The form's values for a stored host, ready to be edited. */
export function hostFormValuesOf(host: SshHost | null): HostFormValues {
  return {
    label: host?.label ?? '',
    hostname: host?.hostname ?? '',
    portText: String(host?.port ?? 22),
    username: host?.username ?? '',
    authMethod: host?.authMethod ?? 'password',
    password: host?.password ?? '',
    savePassword: host?.password != null,
    keyId: host?.keyId ?? null,
    jumpHostId: host?.jumpHostId ?? null,
    tmuxAttach: host?.tmuxAttach ?? false,
    tmuxSessionName: host?.tmuxSessionName ?? '',
  };
}

/** Which field each refused value belongs to, from the store's own schema. */
export function validateHostInput(input: SshHostInput): HostFormIssue[] {
  const parsed = hostInputSchema.safeParse(input);
  const issues: HostFormIssue[] =
    input.authMethod === 'key' && input.keyId === null
      ? [{ field: 'keyId', kind: 'required' }]
      : [];
  if (parsed.success) {
    return issues;
  }
  for (const field of FORM_FIELDS) {
    const fieldIssues = parsed.error.issues.filter(issue => issue.path[0] === field);
    if (fieldIssues.length > 0) {
      let kind: HostFormErrorKind = 'required';
      if (field === 'port') {
        kind = 'invalidPort';
      } else if (fieldIssues.some(issue => issue.code === 'custom')) {
        kind = 'invalidCharacters';
      }
      issues.push({ field, kind });
    }
  }
  return issues;
}

export function hostFormIssue(
  issues: readonly HostFormIssue[],
  field: HostFormField
): HostFormErrorKind | undefined {
  return issues.find(issue => issue.field === field)?.kind;
}

/**
 * The hosts a jump picker can offer: every other host whose own jump chain does
 * not come back to `hostId`. A host behind a chosen jump would close a loop, and
 * the store refuses one, so the picker never offers it.
 */
export function jumpHostCandidates(hosts: readonly SshHost[], hostId: string | null): SshHost[] {
  const byId = new Map(hosts.map(host => [host.id, host]));
  return hosts.filter(candidate => {
    if (candidate.id === hostId) {
      return false;
    }
    const seen = new Set<string>();
    let current = candidate.jumpHostId;
    while (current !== null && !seen.has(current)) {
      if (current === hostId) {
        return false;
      }
      seen.add(current);
      current = byId.get(current)?.jumpHostId ?? null;
    }
    return true;
  });
}
