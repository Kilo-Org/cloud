/**
 * The exact personal environment-build reads one scoped browser session may make. The web app
 * mints `cloud-agent-next:environment-build.read` from that session; the Worker admits the token
 * only on these GET paths. Build, cancel and the deletion notice stay on the customer token,
 * because they mutate.
 */
export const PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE = 'cloud-agent-next:environment-build.read';

/** The canonical names of the personal reads; other procedures keep their existing admission. */
const PERSONAL_ENVIRONMENT_BUILD_READ_NAMES = [
  'getEnvironmentBuildStatus',
  'getEnvironmentBuildLogs',
] as const;

export type PersonalEnvironmentBuildRead = (typeof PERSONAL_ENVIRONMENT_BUILD_READ_NAMES)[number];

/** The same reads by tRPC procedure name, for the router's own guard. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES: Readonly<Record<string, true>> =
  Object.fromEntries(PERSONAL_ENVIRONMENT_BUILD_READ_NAMES.map(name => [name, true]));

/** Each read's own exact request path; every other path keeps its existing admission. */
export const PERSONAL_ENVIRONMENT_BUILD_READ_PATHS: Readonly<
  Record<string, PersonalEnvironmentBuildRead | undefined>
> = Object.fromEntries(PERSONAL_ENVIRONMENT_BUILD_READ_NAMES.map(name => [`/trpc/${name}`, name]));
