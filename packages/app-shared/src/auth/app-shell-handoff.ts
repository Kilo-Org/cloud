import * as z from 'zod';

/**
 * The app-shell hand-off contract shared by web (which validates targets and
 * mints tokens) and mobile (which opens the start URL). Both clients read these
 * values from one module so a target, provider, or route change cannot drift
 * between them.
 */

/**
 * The app-shell URL space. Every route in `src/app/(app-shell)/app-shell` lives
 * under this prefix, and the shell session cookie is set with `Path` equal to
 * it, so the browser never presents that cookie outside the shell.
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
  z.object({ page: z.literal('organization-sso'), organizationId: organizationIdSchema }),
  z.object({
    page: z.literal('organization-data-collection'),
    organizationId: organizationIdSchema,
  }),
]);

export type AppShellTarget = z.infer<typeof appShellTargetSchema>;

/**
 * The organization whose membership the hand-off must verify before minting a
 * token, when the target names one.
 */
export function organizationIdOfTarget(target: AppShellTarget): string | null {
  return 'organizationId' in target && target.organizationId ? target.organizationId : null;
}
