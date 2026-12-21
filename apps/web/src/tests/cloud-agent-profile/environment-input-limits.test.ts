/**
 * The update mutation's input schemas are the transport bound on how many
 * variables and secret changes one request may carry. They are exercised here
 * because the bound has to hold before any handler runs.
 */
import {
  ENVIRONMENT_LIMITS,
  ENVIRONMENT_SETUP_LIMITS,
  environmentPlainVarsSchema as sharedPlainVarsSchema,
  environmentRequiredHostsSchema,
  environmentSecretChangesSchema as sharedSecretChangesSchema,
  environmentSecretsSchema,
} from '@kilocode/cloud-agent-profile';
import {
  environmentPlainVarsSchema,
  environmentSecretChangesSchema,
} from '@/routers/cloud-environments-router';

function plainVars(count: number): Record<string, string> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`VAR_${index}`, 'value']));
}

function secretChanges(count: number): Array<{ key: string; value: string }> {
  return Array.from({ length: count }, (_, index) => ({
    key: `SECRET_${index}`,
    value: 'value',
  }));
}

describe('environment update input limits', () => {
  test('bounds the plaintext variables at the variable cap', () => {
    expect(
      environmentPlainVarsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS)).success
    ).toBe(true);
    expect(
      environmentPlainVarsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS + 1)).success
    ).toBe(false);
  });

  test('bounds the secret change list at one whole replacement', () => {
    expect(
      environmentSecretChangesSchema.safeParse(secretChanges(2 * ENVIRONMENT_LIMITS.MAX_VARS))
        .success
    ).toBe(true);
    expect(
      environmentSecretChangesSchema.safeParse(secretChanges(2 * ENVIRONMENT_LIMITS.MAX_VARS + 1))
        .success
    ).toBe(false);
  });

  test('re-exports the canonical schemas without local copies', () => {
    expect(environmentPlainVarsSchema).toBe(sharedPlainVarsSchema);
    expect(environmentSecretChangesSchema).toBe(sharedSecretChangesSchema);
  });

  test('bounds create-environment secret maps at the variable cap', () => {
    expect(environmentSecretsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS)).success).toBe(
      true
    );
    expect(
      environmentSecretsSchema.safeParse(plainVars(ENVIRONMENT_LIMITS.MAX_VARS + 1)).success
    ).toBe(false);
  });

  test('bounds required hosts at the shared required-host limit', () => {
    const hosts = (count: number) =>
      Array.from({ length: count }, (_, index) => `h${index}.example.com`);
    expect(
      environmentRequiredHostsSchema.safeParse(hosts(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS))
        .success
    ).toBe(true);
    expect(
      environmentRequiredHostsSchema.safeParse(
        hosts(ENVIRONMENT_SETUP_LIMITS.MAX_REQUIRED_HOSTS + 1)
      ).success
    ).toBe(false);
  });
});
