import * as z from 'zod';

/**
 * The app-shell URL space shared by the web router and the native hand-off
 * builder. Every shell page lives under this prefix, and the shell session
 * cookie is scoped to it.
 */
export const APP_SHELL_PREFIX = '/app-shell';

/** The shell entry point the native app opens with a one-time hand-off token. */
export const APP_SHELL_HANDOFF_PATH = `${APP_SHELL_PREFIX}/handoff`;

/** The route that mints a hand-off from the browser's own session. */
export const APP_SHELL_HANDOFF_START_PATH = `${APP_SHELL_HANDOFF_PATH}/start`;

/**
 * The providers whose connect/manage page the shell hosts. Bitbucket is absent
 * on purpose: the app connects Bitbucket natively.
 */
export const APP_SHELL_PLATFORMS = ['github', 'gitlab', 'slack', 'linear', 'discord'] as const;

export type AppShellPlatform = (typeof APP_SHELL_PLATFORMS)[number];

export function isAppShellPlatform(value: string): value is AppShellPlatform {
  return (APP_SHELL_PLATFORMS as readonly string[]).includes(value);
}

const organizationIdSchema = z.uuid();
const usageIdSchema = z.uuid();
const platformSchema = z.enum(APP_SHELL_PLATFORMS);

/**
 * Every page the native app may hand off to, with the identifiers each one
 * needs. The hand-off mutation validates against this union, so a target the
 * app never asked for is refused before a token exists.
 */
export const appShellTargetSchema = z.discriminatedUnion('page', [
  z.object({ page: z.literal('github-app'), organizationId: organizationIdSchema.optional() }),
  z.object({
    page: z.literal('integration'),
    platform: platformSchema,
    organizationId: organizationIdSchema.optional(),
  }),
  z.object({ page: z.literal('connected-accounts') }),
  z.object({ page: z.literal('kilo-pass-refer') }),
  z.object({ page: z.literal('personal-access-tokens') }),
  z.object({ page: z.literal('organization-sso'), organizationId: organizationIdSchema }),
  z.object({
    page: z.literal('organization-data-collection'),
    organizationId: organizationIdSchema,
  }),
  z.object({ page: z.literal('organization-auto-routing'), organizationId: organizationIdSchema }),
  z.object({
    page: z.literal('organization-request-log-details'),
    organizationId: organizationIdSchema,
    usageId: usageIdSchema,
  }),
]);

export type AppShellTarget = z.infer<typeof appShellTargetSchema>;

/** Serializes a hand-off target into the query the start route validates. */
export function appShellHandoffTargetQuery(target: AppShellTarget): string {
  const params = new URLSearchParams({ page: target.page });
  if ('platform' in target) {
    params.set('platform', target.platform);
  }
  if ('organizationId' in target && target.organizationId) {
    params.set('organizationId', target.organizationId);
  }
  if ('usageId' in target) {
    params.set('usageId', target.usageId);
  }
  return params.toString();
}

/** The browser start path for a target, including the validated query. */
export function appShellHandoffStartPath(target: AppShellTarget): string {
  return `${APP_SHELL_HANDOFF_START_PATH}?${appShellHandoffTargetQuery(target)}`;
}
