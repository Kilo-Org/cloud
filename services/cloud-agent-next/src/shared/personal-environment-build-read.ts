import { CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE } from '@kilocode/uts-contracts';

/**
 * The exact environment-build reads one personal browser session may reach. The web app mints
 * `cloud-agent-next:environment-build.read` from a scoped browser session; the Worker admits that
 * token only on these two GET paths.
 * Build, cancel and the deletion notice stay on the customer token, because they mutate.
 */
export const PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE = CLOUD_AGENT_NEXT_ENVIRONMENT_BUILD_READ_SCOPE;

/** The permitted personal environment-build read procedures, in contract order. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES = [
  'getEnvironmentBuildStatus',
  'getEnvironmentBuildLogs',
] as const;

export type PersonalEnvironmentBuildRead =
  (typeof PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES)[number];

/** The same reads by tRPC procedure name, for the router's own guard. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES: Readonly<Record<string, true>> =
  Object.fromEntries(
    PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES.map(procedure => [procedure, true] as const)
  );

/**
 * Each read's own exact request path, derived from the procedure names; every other path keeps its
 * existing admission.
 */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PATHS: Readonly<
  Record<string, PersonalEnvironmentBuildRead | undefined>
> = Object.fromEntries(
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES.map(
    procedure => [`/trpc/${procedure}`, procedure] as const
  )
);
