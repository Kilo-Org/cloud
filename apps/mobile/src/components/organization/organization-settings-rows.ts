import { type AppShellTarget } from '@kilocode/app-shared/auth';
import {
  canManageOrganization,
  canManageOrganizationBilling,
  isOrganizationGroupsEnabled,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { type Href } from 'expo-router';

import { DirectionalLogs } from '@/components/ui/directional-icons';
import {
  Bot,
  Cpu,
  KeyRound,
  LineChart,
  Lock,
  type LucideIcon,
  ScrollText,
  Server,
  Shield,
  SlidersHorizontal,
  UsersRound,
} from '@/components/ui/icons';
import { i18n } from '@/i18n';
import { providerKeysHref } from '@/lib/byok/provider-key-scope';
import { WEB_BASE_URL } from '@/lib/config';

/**
 * The organization destinations the hub lists, in the two shapes it opens
 * them: the web pages this app does not reimplement, and the areas the app
 * reads and writes itself.
 *
 * Every web row opens the page that already owns the setting. The list, its
 * plan gate, and its destinations follow
 * `apps/web/src/app/(app)/components/OrganizationAppSidebar.tsx` plus the gate
 * each web page applies to itself, so a member never sees a row that would
 * bounce them off the page it opened:
 *
 * - `sso-and-domain` and `data-collection` are dashboard cards on the full web,
 *   but the app shell owns both, so those two rows hand off to shell pages
 *   instead of the full-web dashboard. The first renders on an enterprise
 *   dashboard and the second on a teams one, the card a teams plan shows where
 *   an enterprise plan shows providers and models;
 * - Service accounts live on an app-shell page for owners and admins, so the
 *   row takes the same role gate the shell page enforces and hands off to it;
 * - Email preferences is a card with no shell page, so it has no row: the
 *   dashboard is a billing surface.
 *
 * Usage, the audit log, request logs, Model Access, guardrails, custom modes,
 * groups and BYOK are the areas the app reads and writes itself, so their rows
 * open the app's own screens instead of a page. Usage is visible to every
 * member, as on the web sidebar, and its row names the viewer's own usage for a
 * role the server answers self-scoped; Auto routing replaces Model Access on
 * non-enterprise organizations and is visible to every member there (read-only
 * for a non-billing role); the audit log's gate is the one its
 * procedure applies (owner role and the enterprise plan); groups take the
 * enterprise plan they are sold with; request logs and BYOK take the sidebar's
 * billing-role gate, which their procedures apply too; Model Access takes the
 * sidebar's billing-role gate on the enterprise plan;
 * guardrails take `owner`/`admin` and the organization's Kilo Encrypt setting,
 * which the guardrails procedure enforces; custom modes take no gate, which is
 * the gate their page has. BYOK additionally opens the app's own provider-keys
 * screen with the organization's scope.
 *
 * Three sidebar destinations have no row here at all: `sub-organizations` and
 * its `distribute-funds` section are a parent-only administration area this app
 * does not reimplement, and `integrations` opens the app's own integrations
 * screen from the members card, so the hub names none of them and links nowhere
 * for them.
 */
type OrgSettingsArea = 'ssoAndDomain' | 'dataCollection' | 'serviceAccounts';

export type OrgSettingsGate = Readonly<{
  role: OrganizationRole | undefined;
  plan: 'teams' | 'enterprise';
}>;

/** Where a row opens: a full-web page, or a shell page reached by hand-off. */
type OrgSettingsRowTarget =
  | Readonly<{ kind: 'web'; url: string }>
  | Readonly<{ kind: 'app-shell'; target: AppShellTarget }>;

export type OrgSettingsRow = Readonly<{
  area: OrgSettingsArea;
  title: string;
  icon: LucideIcon;
  /** The destination that owns the setting. */
  target: OrgSettingsRowTarget;
}>;

/**
 * The areas the app reads and writes itself, each opening its own screen
 * instead of a web page.
 */
type OrgInAppSettingsArea =
  | 'customModes'
  | 'groups'
  | 'usageDetails'
  | 'auditLogs'
  | 'requestLogs'
  | 'providersAndModels'
  | 'guardrails'
  | 'byok';

export type OrgInAppSettingsRow = Readonly<{
  area: OrgInAppSettingsArea;
  title: string;
  icon: LucideIcon;
  /** The in-app screen that shows the area. */
  href: Href;
}>;

export type OrgInAppSettingsGate = Readonly<{
  role: OrganizationRole | undefined;
  plan: 'teams' | 'enterprise';
  /**
   * The organization's Kilo Encrypt setting, which decides whether guardrails
   * exist. `undefined` while the membership payload is still on its way, so the
   * guardrails row waits for the same payload the web group below it waits for
   * instead of appearing a frame later and moving that group.
   */
  guardrailsEnabled: boolean | undefined;
}>;

type OrgSettingsRowSpec = Readonly<{
  area: OrgSettingsArea;
  icon: LucideIcon;
  visible: (gate: OrgSettingsGate) => boolean;
}> &
  (
    | {
        /** The page's path after `/organizations/<id>`. */
        readonly suffix: string;
      }
    | {
        /**
         * The shell page that owns this card. The full web shows these cards
         * only inside the app shell, and service accounts are managed there too,
         * so the row hands off to that page instead of a full-web path.
         */
        readonly shellPage:
          | 'organization-sso'
          | 'organization-data-collection'
          | 'organization-service-accounts';
      }
  );

const ROW_SPECS: readonly OrgSettingsRowSpec[] = [
  // The SSO card renders only on an enterprise dashboard. It is a card rather
  // than a page of its own, and the app shell owns it, so the row opens the
  // shell page.
  {
    area: 'ssoAndDomain',
    icon: Lock,
    shellPage: 'organization-sso',
    visible: gate => gate.plan === 'enterprise',
  },
  // Data collection card: the teams dashboard shows it in place of providers
  // and models, and the app shell owns the card. Email preferences is a
  // dashboard card with no shell page, and the dashboard links to the seats
  // purchase, so the hub lists no row for it.
  {
    area: 'dataCollection',
    icon: Server,
    shellPage: 'organization-data-collection',
    visible: gate => gate.plan === 'teams',
  },
  // Service accounts: the shell page and every server action behind it refuse
  // members and billing managers, so the row takes the same owner/admin gate.
  {
    area: 'serviceAccounts',
    icon: Bot,
    shellPage: 'organization-service-accounts',
    visible: gate => canManageOrganization(gate.role),
  },
];

const TITLE_KEYS = {
  ssoAndDomain: 'organization.settingsOnWeb.ssoAndDomain',
  dataCollection: 'organization.settingsOnWeb.dataCollection',
  serviceAccounts: 'organization.settingsOnWeb.serviceAccounts',
} satisfies Record<OrgSettingsArea, string>;

/**
 * The audit log's gate. Both the web page and `organizations.auditLogs.*`
 * require the owner role on the enterprise plan, so both the settings row and
 * the screen's own guard read this.
 */
export function canViewOrgAuditLog(
  role: OrganizationRole | undefined,
  plan: 'teams' | 'enterprise'
): boolean {
  return role === 'owner' && plan === 'enterprise';
}

type OrgInAppSettingsRowSpec = Readonly<{
  area: OrgInAppSettingsArea;
  icon: LucideIcon;
  /** The screen that owns the area, scoped to the organization it was opened for. */
  href: (organizationId: string) => Href;
  visible: (gate: OrgInAppSettingsGate) => boolean;
}>;

const IN_APP_ROW_SPECS: readonly OrgInAppSettingsRowSpec[] = [
  // "Custom modes": no gate in the sidebar or on the page, so every member
  // reaches the native list and the server decides whether a write lands.
  {
    area: 'customModes',
    icon: SlidersHorizontal,
    href: () => '/(app)/(tabs)/(3_profile)/organization/modes',
    visible: () => true,
  },
  // "Groups": enterprise only, which is the plan its page redirects away from.
  // Its own icon, so the row is not read as the Members row above it.
  {
    area: 'groups',
    icon: UsersRound,
    href: () => '/(app)/(tabs)/(3_profile)/organization/groups',
    visible: gate => isOrganizationGroupsEnabled(gate.plan),
  },
  // "Usage": the app's own usage screen reads the same summary, series and
  // breakdown the web page charts, so the row opens the screen. Every member
  // sees it, as on the web sidebar, and nothing in its gate needs a payload.
  {
    area: 'usageDetails',
    icon: LineChart,
    href: () => '/(app)/(tabs)/(3_profile)/organization/usage',
    visible: () => true,
  },
  // "Audit logs": the gate its procedure applies, which the screen repeats to
  // itself. The row opens the screen rather than the web page.
  {
    area: 'auditLogs',
    icon: ScrollText,
    href: () => '/(app)/(tabs)/(3_profile)/organization/audit-log',
    visible: gate => canViewOrgAuditLog(gate.role, gate.plan),
  },
  // "Request logs": the sidebar's billing-role gate, and the procedure behind
  // the page answers only that role, so the row and the screen read one gate.
  // Not `FileText`, which is the Invoices row in the same card, and not Audit
  // logs' `ScrollText`. The glyph is the one the screen's empty state draws, and
  // it carries its bullets on the reading-start side, so both go through
  // `DirectionalLogs` and mirror together in right-to-left.
  {
    area: 'requestLogs',
    icon: DirectionalLogs,
    href: () => '/(app)/(tabs)/(3_profile)/organization/request-logs',
    visible: gate => canManageOrganizationBilling(gate.role),
  },
  // "Auto routing" / "Model Access": non-enterprise organizations show the
  // Auto routing hand-off to every member, read-only for a role that cannot
  // manage billing, while enterprise Model Access keeps the web sidebar's
  // billing-role gate.
  {
    area: 'providersAndModels',
    icon: Cpu,
    href: () => '/(app)/(tabs)/(3_profile)/organization/providers-and-models',
    visible: gate => gate.plan === 'teams' || canManageOrganizationBilling(gate.role),
  },
  // Guardrails: owner/admin and the organization's Kilo Encrypt setting, which
  // the guardrails procedure itself enforces.
  {
    area: 'guardrails',
    icon: Shield,
    href: () => '/(app)/(tabs)/(3_profile)/organization/guardrails',
    visible: gate => canManageOrganization(gate.role) && gate.guardrailsEnabled === true,
  },
  // BYOK: the sidebar's billing-role gate, and the app's own provider-keys
  // screen with this organization's scope.
  {
    area: 'byok',
    icon: KeyRound,
    href: organizationId => providerKeysHref({ kind: 'organization', organizationId }),
    visible: gate => canManageOrganizationBilling(gate.role),
  },
];

const IN_APP_TITLE_KEYS = {
  customModes: 'agentChat.modePicker.customModes',
  groups: 'organization.settingsOnWeb.groups',
  // The copy's own name keeps its group prefix: the web sidebar lists the same
  // area under Dashboard, and check:i18n refuses a second key with this copy.
  usageDetails: 'organization.settingsOnWeb.usageDetails',
  auditLogs: 'organization.settingsOnWeb.auditLogs',
  requestLogs: 'organization.settingsOnWeb.requestLogs',
  providersAndModels: 'organization.settingsOnWeb.providersAndModels',
  // Guardrails opens the app's own AI Guardrails screen, so this row reads
  // that screen's title: the hub and the screen one tap away name it alike.
  guardrails: 'organizationGuardrails.title',
  byok: 'organization.settingsOnWeb.byok',
} satisfies Record<OrgInAppSettingsArea, string>;

/**
 * The usage screen reads the whole organization for a billing role and only the
 * viewer's own usage for every other role, so the one row that opens it is named
 * for the scope that role reads. Providers and models is named for the plan's
 * page: Auto routing below enterprise, the model form there.
 */
function titleForArea(area: OrgInAppSettingsArea, gate: OrgInAppSettingsGate): string {
  if (area === 'usageDetails' && !canManageOrganizationBilling(gate.role)) {
    return i18n.t('usage.orgSelfEntryTitle');
  }
  if (area === 'providersAndModels' && gate.plan !== 'enterprise') {
    return i18n.t('organizationModelAccess.autoRouting');
  }
  return i18n.t(IN_APP_TITLE_KEYS[area]);
}

/**
 * The rows this plan may open, in the order the section shows them. A row whose
 * gate fails is absent rather than disabled: the web page would refuse it too,
 * and a control that cannot work is not a control.
 */
export function visibleOrgSettingsRows(
  gate: OrgSettingsGate,
  organizationId: string
): readonly OrgSettingsRow[] {
  return ROW_SPECS.filter(spec => spec.visible(gate)).map((spec): OrgSettingsRow => ({
    area: spec.area,
    title: i18n.t(TITLE_KEYS[spec.area]),
    icon: spec.icon,
    target:
      'shellPage' in spec
        ? { kind: 'app-shell', target: { page: spec.shellPage, organizationId } }
        : { kind: 'web', url: `${WEB_BASE_URL}/organizations/${organizationId}${spec.suffix}` },
  }));
}

/**
 * The in-app rows this role and plan may open, in the order the card shows
 * them, each already carrying the organization it was opened for.
 *
 * The role and the plan arrive on the organization row that decides whether the
 * hub renders at all, so usage, the audit log, request logs and Model Access
 * paint on the hub's first frame. Guardrails also reads the organization's Kilo
 * Encrypt setting, so it lands with the membership payload — the same commit
 * that paints the web rows below it, so nothing already on screen moves.
 */
export function visibleInAppSettingsRows(
  gate: OrgInAppSettingsGate,
  organizationId: string
): readonly OrgInAppSettingsRow[] {
  return IN_APP_ROW_SPECS.filter(spec => spec.visible(gate)).map(spec => ({
    area: spec.area,
    title: titleForArea(spec.area, gate),
    icon: spec.icon,
    href: spec.href(organizationId),
  }));
}
