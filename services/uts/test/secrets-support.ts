import {
  type UtsSecretName,
  type UtsSecretValues,
  type UtsSecrets,
  isUtsSecretName,
} from '../src/secrets';
import type { SignInEnv, SignInInput, SignInVarName } from '../src/signin/providers/config';

/** A secrets read holding `values`, as the bundle answers. */
export function secretsOf(values: UtsSecretValues = {}): UtsSecrets {
  return { status: 'read', values };
}

/** Vars and secrets in one record, the way a test writes an environment's settings. */
export type FlatSettings = Partial<Record<SignInVarName | UtsSecretName, string>>;

function split(flat: FlatSettings): {
  vars: Record<string, string | undefined>;
  values: Partial<Record<UtsSecretName, string>>;
} {
  const vars: Record<string, string | undefined> = {};
  const values: Partial<Record<UtsSecretName, string>> = {};
  for (const [name, value] of Object.entries(flat)) {
    if (isUtsSecretName(name)) values[name] = value;
    else vars[name] = value;
  }
  return { vars, values };
}

/** Splits flat settings into the vars and the secrets read the sign-in readers take. */
export function signInInput(flat: FlatSettings): SignInInput {
  const { vars, values } = split(flat);
  // Every key that is not a secret name is a var name of `FlatSettings`.
  return { vars: vars as SignInEnv, secrets: secretsOf(values) };
}

/**
 * Flat settings as Worker env entries for a development run: the vars as they are, the secrets as
 * the local bundle in `UTS_LOCAL_SECRETS` (src/secrets.ts).
 */
export function envSettings(flat: FlatSettings): SignInEnv & { UTS_LOCAL_SECRETS: string } {
  const { vars, values } = split(flat);
  // Every key that is not a secret name is a var name of `FlatSettings`.
  return { ...(vars as SignInEnv), UTS_LOCAL_SECRETS: JSON.stringify(values) };
}
