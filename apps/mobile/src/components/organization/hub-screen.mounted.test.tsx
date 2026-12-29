/* eslint-disable max-lines -- One suite covers the hub's rename control, its settings availability, the billing card's loading states and the Kilo Pass placeholder, all against the same mocked data layer and fixture. */
// The organization hub's rename control is icon-only. Before this slice it
// rendered a bare `<Pencil size={16} />`, so its accessibility node was the
// 16dp glyph and the audit read it below the 28dp floor. This suite pins the
// control to the shared IconButton box (>= 28dp per side, >= 44pt reach) and
// proves its tap opens the rename sheet. The role gate (`showMoney`) still
// decides whether the control exists at all.

// eslint-disable-next-line import/no-nodejs-modules -- vitest-only theme-token guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { ORGANIZATION_NAME_MAX_LENGTH } from '@kilocode/app-shared/organizations';
import { createElement, isValidElement, type ReactNode } from 'react';
import { act, type TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test/render-with-providers';
import { compiledDimensions, compiledLengthDp } from '@/test/native-dimensions';

import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { AddCreditsRow } from '@/components/add-credits-row';
import { type OrgKiloPassRowState, type OrgKiloPassSummary } from './org-kilo-pass-row-state';
import { OrganizationHubScreen } from './hub-screen';

/** The smallest box the control-size audit accepts on a control's own node. */
const MIN_BOX_DP = 28;
/** DESIGN.md: the target every control must reach, in points. */
const MIN_REACH_DP = 44;
/** One Tailwind spacing unit, in dp. */
const SPACING_UNIT_DP = 4;

const boundary = vi.hoisted(() => ({
  role: 'owner' as string,
  name: 'Acme',
  parentOrganizationId: null as string | null | undefined,
  requireSeats: false,
  seatCount: { used: 1, total: 1 },
  balance: 5_000_000,
  plan: 'teams' as 'teams' | 'enterprise',
  isTrialExpiredForEnforcement: false,
  /** The trial readout `organizations.list` carries; null for a subscribed org. */
  trialStatus: null as string | null,
  trialEndsAt: null as string | null,
}));
const routerPush = vi.hoisted(() => vi.fn());
const openExternalUrlMock = vi.hoisted(() => vi.fn());
const openAppShellHandoffMock = vi.hoisted(() => vi.fn());
const kiloPassQuery = vi.hoisted(() => ({ enabled: [] as boolean[] }));
const membersQuery = vi.hoisted(() => ({
  data: undefined as
    | {
        parent_organization_id: string | null;
        settings: { minimum_balance?: number };
        company_domain?: string | null;
      }
    | undefined,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));
const companyDomainMutation = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isPending: false,
  isError: false,
  error: null as unknown,
}));
// The membership read settles offline (`SETTLE_WHILE_OFFLINE`), so the screen's
// offline wording reads the committed connectivity state; the harness carries it.
const connectivity = vi.hoisted(() => ({ value: 'online' as 'online' | 'offline' | 'unknown' }));

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('@kilocode/app-shared/utils', () => ({
  fromMicrodollars: (microdollars: number) => microdollars / 1_000_000,
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role: string) => role === 'owner' || role === 'admin',
  useOrgBoundary: () => ({
    organizationId: 'org-1',
    role: boundary.role,
    org: {
      organizationId: 'org-1',
      organizationName: boundary.name,
      parentOrganizationId: boundary.parentOrganizationId,
      balance: boundary.balance,
      requireSeats: boundary.requireSeats,
      seatCount: boundary.seatCount,
      plan: boundary.plan,
      isTrialExpiredForEnforcement: boundary.isTrialExpiredForEnforcement,
      trialStatus: boundary.trialStatus,
      trialEndsAt: boundary.trialEndsAt,
    },
    isResolving: false,
  }),
  useOrgWithMembers: () => membersQuery,
  // Mirrors the hook's derivation over the same mocked membership payload: no
  // payload behind a failed fetch is the only unavailable shape now.
  useOrgParentLink: (_organizationId: string | null, listParentLink: string | null | undefined) => {
    const membershipParentLink = membersQuery.data?.parent_organization_id;
    const reportedParentLink = listParentLink ?? membershipParentLink;
    return {
      membership: membersQuery,
      parentLink: reportedParentLink ?? (membershipParentLink === null ? null : undefined),
      membershipUnavailable: membersQuery.data == null && membersQuery.isError,
    };
  },
  useOrgKiloPassSummary: (_organizationId: string, enabled: boolean) => {
    kiloPassQuery.enabled.push(enabled);
    return { data: undefined, isError: false, refetch: vi.fn() };
  },
}));

vi.mock('@/lib/hooks/use-organization-mutations', () => ({
  useOrganizationMutations: () => ({
    rename: { mutateAsync: vi.fn() },
    updateCompanyDomain: companyDomainMutation,
  }),
}));

// The hub obeys the Profile tab's hide-balance preference; this suite pins both
// renderings from a hoisted state each case sets.
const hideBalancePref = vi.hoisted(() => ({
  hideBalance: false,
  hasLoaded: true,
}));

vi.mock('@/lib/hooks/use-hide-balance-preference', () => ({
  useHideBalancePreference: () => ({
    hideBalance: hideBalancePref.hideBalance,
    hasLoaded: hideBalancePref.hasLoaded,
    setHideBalance: vi.fn(),
  }),
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: 'gray', foreground: 'black' }),
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org-1', setOrganizationId: vi.fn() }),
}));

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.kilo.test' }));

/** Whether the storefront rule lets the lapsed-plan banner link to the web. */
const storefrontRule = vi.hoisted(() => ({ linkAllowed: true }));

vi.mock('@/lib/billing/external-purchase-link', () => ({
  useCanLinkExternalPurchase: () => storefrontRule.linkAllowed,
}));

vi.mock('@/lib/external-link', () => ({ openExternalUrl: openExternalUrlMock }));
vi.mock('@/lib/app-shell-handoff', () => ({ openAppShellHandoff: openAppShellHandoffMock }));

vi.mock('@/lib/format', () => ({
  formatPrefixedMoney: (amount: number) => `$${amount}`,
  formatNumber: String,
  // The billing model's trial pill states the trial end; the date's own
  // formatting is the real module's job and is pinned in its unit test.
  formatDate: (date: Date) => date.toISOString().slice(0, 10),
}));

vi.mock('@/lib/utils', () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(' '),
  // The billing model parses the trial end with the shared helper, which exists
  // to read timestamps Hermes' own `new Date` cannot.
  parseTimestamp: (value: string) => new Date(value),
}));

// A suite that sets `current` pins the row state it needs; every other suite
// renders what the real mapper derives from the mocked payloads, including the
// loading state the row shows while the summary query has no data
// (`org-kilo-pass-row-state.ts`).
const kiloPassRowState = vi.hoisted(() => ({
  current: null as null | {
    subtitle: string;
    attention: boolean;
    tone: 'default' | 'muted' | 'warn';
    action: 'retry' | 'none';
    actionLabel: string | null;
    accessibilityHint: string | null;
    loading: boolean;
  },
}));

vi.mock('@/components/organization/org-kilo-pass-row-state', async importOriginal => {
  const actual = (await importOriginal()) as {
    getOrgKiloPassRowState: (params: {
      data: OrgKiloPassSummary | undefined;
      isError: boolean;
    }) => OrgKiloPassRowState;
  };
  return {
    getOrgKiloPassRowState: (params: {
      data: OrgKiloPassSummary | undefined;
      isError: boolean;
    }): OrgKiloPassRowState => kiloPassRowState.current ?? actual.getOrgKiloPassRowState(params),
  };
});
vi.mock('@/components/organization/org-usage-stats', () => ({ OrgUsageStats: 'OrgUsageStats' }));

// The block's own paint (icon, tint, action press) is covered by its mounted
// test; this suite asserts which plan state the hub hands it.
vi.mock('@/components/organization/plan-refusal', () => ({
  OrganizationPlanRefusal: 'OrganizationPlanRefusal',
}));

vi.mock('@/components/organization/company-domain-sheet', () => ({
  CompanyDomainSheet: 'CompanyDomainSheet',
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: () => null,
}));

vi.mock('@/components/rename-modal', () => ({ RenameModal: 'RenameModal' }));

// The header is not what this suite measures, but the rename control now lives
// in its trailing slot, so the mock renders `headerRight` as its child instead
// of dropping it: the control keeps being found, measured and pressed below.
// `vi.mock` hoists this factory above the file's imports, so it imports
// `createElement` itself; a top-level import is not initialized yet here.
vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return {
    ScreenHeader: ({ headerRight, title }: { headerRight?: React.ReactNode; title?: string }) =>
      h('ScreenHeader', { title }, headerRight),
  };
});

vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));

vi.mock('@/components/add-credits-row', () => ({ AddCreditsRow: 'AddCreditsRow' }));

vi.mock('@/components/kilo-pass/kilo-pass-icon', () => ({ KiloPassIcon: 'KiloPassIcon' }));

vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));

vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
  DirectionalLogs: 'DirectionalLogs',
}));

// Every icon the hub composes, including the web-settings rows' own set: the
// row table resolves them at module scope, so a missing export fails collection.
vi.mock('@/components/ui/icons', () => ({
  Bell: 'Bell',
  Building2: 'Building2',
  Cpu: 'Cpu',
  CreditCard: 'CreditCard',
  FileText: 'FileText',
  KeyRound: 'KeyRound',
  LineChart: 'LineChart',
  Lock: 'Lock',
  Logs: 'Logs',
  Mail: 'Mail',
  Pencil: 'Pencil',
  Plug: 'Plug',
  Receipt: 'Receipt',
  ScrollText: 'ScrollText',
  Server: 'Server',
  Shield: 'Shield',
  SlidersHorizontal: 'SlidersHorizontal',
  Users: 'Users',
  UsersRound: 'UsersRound',
  Wallet: 'Wallet',
}));

vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));

// The Kilo Pass row's unresolved state renders the UI skeleton, whose real
// component reaches expo-linear-gradient and the reanimated worklets; neither
// is loaded in this project.
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));

vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));

vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  useCommittedConnectivityStatus: () => connectivity.value,
}));

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  FadeIn: { duration: () => ({}) },
}));

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
}));

/** Read a Tailwind `h-*`/`w-*` class as dp (`h-[32px]` or `h-8`). */
function sideFromClass(className: unknown, axis: 'h' | 'w'): number {
  const source = typeof className === 'string' ? className : '';
  const arbitrary = new RegExp(String.raw`(?:^|\s)${axis}-\[(\d+(?:\.\d+)?)px\]`).exec(source);
  if (arbitrary?.[1]) {
    return Number(arbitrary[1]);
  }
  const scaled = new RegExp(String.raw`(?:^|\s)${axis}-(\d+(?:\.\d+)?)(?!\S)`).exec(source);
  if (scaled?.[1]) {
    return Number(scaled[1]) * SPACING_UNIT_DP;
  }
  throw new Error(`no ${axis} size in class: ${source}`);
}

/** The reach added per side by `hitSlop`, whatever shape it takes. */
function hitSlopPerSide(hitSlop: unknown): number {
  if (typeof hitSlop === 'number') {
    return hitSlop;
  }
  if (hitSlop != null && typeof hitSlop === 'object') {
    const sides = hitSlop as Record<string, number | undefined>;
    return Math.min(sides.top ?? 0, sides.bottom ?? 0, sides.left ?? 0, sides.right ?? 0);
  }
  return 0;
}

/** The plan refusal block the header's siblings render, wherever it appears. */
function refusals(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAllByType('OrganizationPlanRefusal');
}

function findRenameControl(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  const title = i18n.t('organization.hub.renameTitle');
  return root.findAll(node => {
    if (typeof node.type !== 'string') {
      return false;
    }
    return node.props.accessibilityLabel === title;
  });
}

async function renderHub() {
  const { renderer, unmount } = await renderWithProviders(createElement(OrganizationHubScreen));
  return { renderer, unmount };
}

beforeEach(() => {
  boundary.role = 'owner';
  boundary.name = 'Acme';
  boundary.parentOrganizationId = null;
  boundary.requireSeats = false;
  boundary.seatCount = { used: 1, total: 1 };
  boundary.balance = 5_000_000;
  boundary.plan = 'teams';
  boundary.isTrialExpiredForEnforcement = false;
  boundary.trialStatus = null;
  boundary.trialEndsAt = null;
  storefrontRule.linkAllowed = true;
  hideBalancePref.hideBalance = false;
  hideBalancePref.hasLoaded = true;
  kiloPassRowState.current = null;
  routerPush.mockClear();
  openExternalUrlMock.mockClear();
  openAppShellHandoffMock.mockClear();
  kiloPassQuery.enabled = [];
  membersQuery.data = { parent_organization_id: null, settings: {}, company_domain: null };
  membersQuery.isError = false;
  connectivity.value = 'online';
  membersQuery.refetch.mockClear();
  companyDomainMutation.mutate.mockReset();
  companyDomainMutation.reset.mockReset();
  companyDomainMutation.isPending = false;
  companyDomainMutation.isError = false;
  companyDomainMutation.error = null;
});

describe('Organization hub card', () => {
  it('shows the organization name once, in the header beside the rename control', async () => {
    const { renderer, unmount } = await renderHub();

    const header = renderer.root.findAllByType('ScreenHeader')[0];
    expect(header?.props.title).toBe('Acme');
    // The card used to repeat the name in its first row, directly under a
    // header that already carried it.
    expect(renderer.root.findAll(node => node.props.children === 'Acme')).toHaveLength(0);
    unmount();
  });

  it('isolates the seat pair so a right-to-left layout cannot mirror it', async () => {
    boundary.requireSeats = true;
    boundary.seatCount = { used: 1, total: 5 };

    const { renderer, unmount } = await renderHub();

    const seats = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.billing.seats'));
    // Left-to-right isolate (U+2066) and pop-directional-isolate (U+2069): the
    // pair reads 1 of 5 in either interface direction.
    expect(seats?.props.value).toBe('\u20661 / 5\u2069');
    unmount();
  });

  it('holds a brand-new seat-enforcing organization at the used count, without a total', async () => {
    // A new organization is created with the enforcement switch on and no
    // seats bought, so its total is 0 and the pair would read `1 / 0` —
    // a row that reads as over capacity on creation day.
    boundary.requireSeats = true;
    boundary.seatCount = { used: 1, total: 0 };

    const { renderer, unmount } = await renderHub();

    const seats = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.billing.seats'));
    expect(seats?.props.value).toBe('1');
    unmount();
  });

  it('offers the top-up on the balance line of an empty balance', async () => {
    boundary.balance = 0;
    storefrontRule.linkAllowed = true;

    const { renderer, unmount } = await renderHub();

    const balance = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.hub.balance'));
    // The control shares the amount's row: a row of its own held nothing but
    // the button once the copy beside it left.
    const trailing: object | null | undefined = balance?.props.trailing;
    expect(isValidElement(trailing) && trailing.type === AddCreditsRow).toBe(true);
    // `inline` drops the control's own block, and `lineAction` keeps the
    // amount's line one text line tall instead of growing it to 48 dp.
    const trailingProps = isValidElement<{ inline?: boolean; lineAction?: boolean }>(trailing)
      ? trailing.props
      : undefined;
    expect(trailingProps).toMatchObject({ inline: true, lineAction: true });
    unmount();
  });

  it('keeps a funded organization on its balance line alone', async () => {
    const { renderer, unmount } = await renderHub();

    const balance = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.hub.balance'));
    expect(balance?.props.value).toBe('$5');
    expect(balance?.props.trailing).toBeUndefined();
    unmount();
  });

  it('leaves an empty balance alone where the platform may not open the top-up', async () => {
    // The storefront rule refuses the link on every Android build, where the
    // shared row paints its label as plain text: a bare caption pinned to the
    // amount would read as a unit of it. The Billing row carries the
    // destination instead.
    boundary.balance = 0;
    storefrontRule.linkAllowed = false;

    const { renderer, unmount } = await renderHub();

    const balance = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.hub.balance'));
    expect(balance?.props.trailing).toBeUndefined();
    unmount();
  });
});

describe('Organization hub usage entry', () => {
  it('hands the usage card the organization entry point for a money role', async () => {
    boundary.role = 'owner';

    const { renderer, unmount } = await renderHub();

    const [card] = renderer.root.findAllByType('OrgUsageStats');
    if (card === undefined) {
      throw new Error('the hub shows the usage card');
    }
    const onPress = card.props.onPress as (() => void) | undefined;
    if (onPress === undefined) {
      throw new Error('a money role reaches the organization usage screen from the card');
    }
    act(() => {
      onPress();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/usage');
    unmount();
  });

  it('leaves the usage card informational for a role whose usage screen is self-scoped', async () => {
    boundary.role = 'member';

    const { renderer, unmount } = await renderHub();

    // The tiles stay organization-wide totals, so the grid never opens a screen
    // that would answer with the viewer's own numbers alone.
    const [card] = renderer.root.findAllByType('OrgUsageStats');
    if (card === undefined) {
      throw new Error('the hub shows the usage card');
    }
    expect(card.props.onPress).toBeUndefined();
    unmount();
  });

  it('names the usage destination row for the scope a member reads', async () => {
    boundary.role = 'member';

    const { renderer, unmount } = await renderHub();

    const rows = renderer.root.findAllByType('ConfigureRow');
    const row = rows.find(node => node.props.title === i18n.t('usage.orgSelfEntryTitle'));
    if (row === undefined) {
      throw new Error('the hub shows the self-scoped usage row');
    }
    // The title alone names the scope, so the row keeps the one-line height its
    // siblings have instead of growing a subtitle that repeats it.
    expect(row.props.subtitle).toBeUndefined();
    expect(
      rows.some(node => node.props.title === i18n.t('organization.settingsOnWeb.usageDetails'))
    ).toBe(false);
    unmount();
  });
});

describe('Organization hub plan', () => {
  const planRow = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.hub.plan'));

  it('names the plan in every state, in the card the seats belong to', async () => {
    const entitled = await renderHub();

    const entitledRow = planRow(entitled.renderer);
    expect(entitledRow?.props.value).toBe(i18n.t('organization.hub.planTeams'));
    // The row never overrides its value ink: the tier reads like every other
    // value in the card.
    expect(entitledRow?.props.valueTone).toBeUndefined();
    // An entitled organization is not warned about a state it is not in, and it
    // carries no status segment and no trial caption.
    expect(entitledRow?.props.valueStatus).toBeUndefined();
    expect(entitledRow?.props.caption).toBeUndefined();
    expect(refusals(entitled.renderer)).toHaveLength(0);
    entitled.unmount();

    boundary.plan = 'enterprise';
    boundary.isTrialExpiredForEnforcement = true;
    const lapsed = await renderHub();

    // A lapsed organization keeps its tier named and states the status beside
    // it: the bare tier beside a block that says there is no active plan reads
    // as a plan that is still running. The tier keeps the row's ordinary ink and
    // the status carries the warning, so the name does not glow with it.
    const lapsedRow = planRow(lapsed.renderer);
    expect(lapsedRow?.props.value).toBe(i18n.t('organization.hub.planEnterprise'));
    expect(lapsedRow?.props.valueTone).toBeUndefined();
    expect(lapsedRow?.props.valueStatus).toMatchObject({
      label: i18n.t('organization.hub.planStatusLapsed'),
      tone: 'danger',
    });
    // No trial runs beside the lapse, so there is nothing for the caption line.
    expect(lapsedRow?.props.caption).toBeUndefined();
    lapsed.unmount();
  });

  it('states the running trial under the plan row, never inside its value', async () => {
    boundary.trialStatus = 'trial_active';
    boundary.trialEndsAt = '2026-11-24T00:00:00.000Z';

    const { renderer, unmount } = await renderHub();

    const expectedDate = formatDate(new Date('2026-11-24T00:00:00.000Z'), i18n.language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    const row = planRow(renderer);
    // The tier alone on the value line, in the row's ordinary ink: the trial is
    // a caption line of its own below the row, so a compact window keeps the
    // value one line tall and a right-to-left interface cannot order the tier
    // after the date.
    expect(row?.props.value).toBe(i18n.t('organization.hub.planTeams'));
    expect(String(row?.props.value)).not.toContain(expectedDate);
    expect(row?.props.valueTone).toBeUndefined();
    // The caption replaces the old wrapped value: no line count is raised on
    // the value, and nothing states the trial as a value status.
    expect(row?.props.valueLines).toBeUndefined();
    expect(row?.props.valueStatus).toBeUndefined();
    expect(row?.props.caption).toBe(
      i18n.t('organization.billing.stateTrialEndsOn', { date: expectedDate })
    );
    // Its own line needs no leading separator, and it states the trial end
    // rather than losing it to the value's ellipsis.
    expect(String(row?.props.caption)).not.toMatch(/^ · /);
    // A running trial is not the lapsed state, so nothing above the card
    // explains an ending that has not happened.
    expect(refusals(renderer)).toHaveLength(0);
    unmount();
  });

  it('explains a lapsed plan with the state alone, leaving the step to the action', async () => {
    boundary.isTrialExpiredForEnforcement = true;

    const { renderer, unmount } = await renderHub();

    const [refusal] = refusals(renderer);
    expect(refusal?.props.message).toBe(i18n.t('organization.hub.planEnded'));
    // The billing action below the sentence is the next step, so the message
    // must not repeat the instruction the surfaces without an action carry.
    expect(refusal?.props.message).not.toBe(i18n.t('common.organizationTrialEnded'));
    unmount();
  });

  it('opens the web billing page for a role that can change the plan', async () => {
    boundary.isTrialExpiredForEnforcement = true;

    const { renderer, unmount } = await renderHub();

    const action = refusals(renderer)[0]?.props.action as
      | { label: string; onPress: () => void }
      | undefined;
    expect(action?.label).toBe(i18n.t('organization.hub.manageBilling'));
    act(() => {
      action?.onPress();
    });

    expect(openExternalUrlMock).toHaveBeenCalledWith(
      'https://app.kilo.test/organizations/org-1/subscriptions',
      { label: i18n.t('organization.hub.manageBilling') }
    );
    unmount();
  });

  it('drops the billing action when the storefront rule refuses the link', async () => {
    storefrontRule.linkAllowed = false;
    boundary.isTrialExpiredForEnforcement = true;

    const { renderer, unmount } = await renderHub();

    const [refusal] = refusals(renderer);
    expect(refusal?.props.action).toBeUndefined();
    // With no action, the sentence has to carry the step and the destination
    // the reader can act on instead of naming someone else.
    expect(refusal?.props.message).toBe(i18n.t('common.organizationTrialEndedBillingAtKiloAi'));
    expect(refusal?.props.message).not.toBe(i18n.t('common.organizationTrialEnded'));
    expect(refusal?.props.message).not.toBe(i18n.t('organization.hub.planEnded'));
    expect(openExternalUrlMock).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the explanation and drops the action for a member', async () => {
    boundary.role = 'member';
    boundary.isTrialExpiredForEnforcement = true;

    const { renderer, unmount } = await renderHub();

    const [refusal] = refusals(renderer);
    // The web billing page refuses this role, so the block states the state
    // without offering a control that would fail, and it keeps the sentence
    // that names who can end it.
    expect(refusal?.props.message).toBe(i18n.t('common.organizationTrialEnded'));
    expect(refusal?.props.action).toBeUndefined();
    unmount();
  });
});

describe('Organization hub balance masking', () => {
  // The mocked org carries balance 5_000_000 → the mocked formatPrefixedMoney paints $5.
  const balanceRow = (renderer: TestRenderer.ReactTestRenderer) =>
    renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.hub.balance'));

  it('paints the amount while the hide-balance preference is off', async () => {
    const { renderer, unmount } = await renderHub();

    const row = balanceRow(renderer);
    expect(row?.props.value).toBe('$5');
    // The spoken label always carries the amount: a node React Native stops
    // handing a label keeps its previous native value on Android, so the
    // masked-until-settled flip to visible must not leave "Balance hidden".
    expect(row?.props.valueAccessibilityLabel).toBe('$5');
    unmount();
  });

  it('masks the amount and speaks the hidden label while the preference is on', async () => {
    hideBalancePref.hideBalance = true;

    const { renderer, unmount } = await renderHub();

    const row = balanceRow(renderer);
    expect(row?.props.value).toBe('*****');
    expect(row?.props.valueAccessibilityLabel).toBe(i18n.t('profile.balanceHidden'));
    // No painted node may carry the amount while it is hidden.
    expect(
      renderer.root.findAll(
        node => typeof node.props.children === 'string' && node.props.children === '$5'
      )
    ).toHaveLength(0);
    unmount();
  });

  it('keeps the amount masked until the preference read settles', async () => {
    hideBalancePref.hideBalance = false;
    hideBalancePref.hasLoaded = false;

    const { renderer, unmount } = await renderHub();

    const row = balanceRow(renderer);
    expect(row?.props.value).toBe('*****');
    expect(row?.props.valueAccessibilityLabel).toBe(i18n.t('profile.balanceHidden'));
    unmount();
  });
});

describe('OrganizationHubScreen rename control', () => {
  it('renders the rename control with at least a 28dp box and a 44pt reach', async () => {
    const { renderer, unmount } = await renderHub();

    const controls = findRenameControl(renderer.root);
    expect(controls).toHaveLength(1);
    const control = controls[0];
    if (!control) {
      throw new Error('rename control not found');
    }

    const height = sideFromClass(control.props.className, 'h');
    const width = sideFromClass(control.props.className, 'w');
    expect(height).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(width).toBeGreaterThanOrEqual(MIN_BOX_DP);

    const slop = hitSlopPerSide(control.props.hitSlop);
    expect(height + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    expect(width + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);

    expect(control.props.accessibilityRole).toBe('button');
    unmount();
  });

  it('keeps the rename glyph on the header ink', async () => {
    const { renderer, unmount } = await renderHub();

    // `colors.foreground` is the token the shared ScreenHeader paints its own
    // chevron with, so the control beside the title carries the same ink.
    expect(renderer.root.findAllByType('Pencil')[0]?.props.color).toBe('black');
    unmount();
  });

  it('compiles the rename control box to at least 28dp with a 44pt reach', async () => {
    const { renderer, unmount } = await renderHub();

    const control = findRenameControl(renderer.root)[0];
    if (!control) {
      throw new Error('rename control not found');
    }

    // The audit reads the control's laid-out node and `hitSlop` never widens
    // it, so assert the box the installed Tailwind and react-native-css
    // compilers emit for the class, not a hand-written utility map.
    const declarations = (await compiledDimensions(control.props.className as string)) as {
      height?: number;
      width?: number;
    }[];
    const box = Object.assign({}, ...declarations) as { height: number; width: number };
    const slop = hitSlopPerSide(control.props.hitSlop);

    expect(box.height).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(box.width).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(box.height + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    expect(box.width + 2 * slop).toBeGreaterThanOrEqual(MIN_REACH_DP);
    unmount();
  });

  it('opens the rename sheet when the control is pressed', async () => {
    const { renderer, unmount } = await renderHub();

    expect(renderer.root.findAll(node => String(node.type) === 'RenameModal')).toHaveLength(0);

    const control = findRenameControl(renderer.root)[0];
    if (!control) {
      throw new Error('rename control not found');
    }
    act(() => {
      (control.props.onPress as () => void)();
    });

    expect(renderer.root.findAll(node => String(node.type) === 'RenameModal')).toHaveLength(1);
    unmount();
  });

  it('keeps a lapsed plan off the rename control and lets the refusal block speak it once', async () => {
    boundary.isTrialExpiredForEnforcement = true;

    const { renderer, unmount } = await renderHub();

    const controls = findRenameControl(renderer.root);
    expect(controls).toHaveLength(1);
    const control = controls[0];
    if (!control) {
      throw new Error('rename control not found');
    }

    // The server refuses every rename while the trial is expired, so the control
    // stays disabled instead of opening a field whose save cannot succeed.
    expect(control.props.disabled).toBe(true);
    expect(control.props.accessibilityState).toEqual({ disabled: true });

    // It keeps its own name and says nothing about the plan: the refusal block
    // below the header states the reason once, so a label that carried it as
    // well would have the screen reader speak the same sentence twice.
    const label = control.props.accessibilityLabel as string;
    expect(label).toBe(i18n.t('organization.hub.renameTitle'));
    expect(label).not.toContain(i18n.t('organization.hub.planEnded'));
    expect(control.props.accessibilityHint).toBeUndefined();
    expect(control.props.onPress).toBeUndefined();

    // The control keeps the header's box, so the title above it does not move.
    expect(sideFromClass(control.props.className, 'h')).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(sideFromClass(control.props.className, 'w')).toBeGreaterThanOrEqual(MIN_BOX_DP);
    expect(String(control.props.className)).toContain('opacity-50');

    // Once on the screen, in the block that owns the sentence.
    const blocks = refusals(renderer);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.props.message).toBe(i18n.t('organization.hub.planEnded'));

    expect(renderer.root.findAll(node => String(node.type) === 'RenameModal')).toHaveLength(0);
    unmount();
  });

  it('leaves the control enabled and unannotated on an active plan', async () => {
    const { renderer, unmount } = await renderHub();

    const controls = findRenameControl(renderer.root);
    expect(controls).toHaveLength(1);
    const control = controls[0];
    if (!control) {
      throw new Error('rename control not found');
    }

    expect(control.props.disabled).not.toBe(true);
    expect(control.props.accessibilityLabel).toBe(i18n.t('organization.hub.renameTitle'));
    expect(control.props.accessibilityHint).toBeUndefined();
    expect(control.props.accessibilityState).toBeUndefined();

    expect(renderer.root.findAll(node => String(node.type) === 'RenameModal')).toHaveLength(0);
    act(() => {
      (control.props.onPress as () => void)();
    });

    expect(renderer.root.findAll(node => String(node.type) === 'RenameModal')).toHaveLength(1);
    unmount();
  });

  it('opens the rename sheet on the whole stored name, up to the server limit', async () => {
    // `RenameModal`'s own default is shorter than a stored organization name can
    // be, and React Native applies `maxLength` to the seeded value: the dialog
    // then opens on a cut name, and saving keeps only what the field shows.
    const longName = 'Northwind Logistics — European Operations and Customer Support Berlin';
    expect(longName.length).toBeGreaterThan(50);
    boundary.name = longName;

    const { renderer, unmount } = await renderHub();
    const control = findRenameControl(renderer.root)[0];
    if (!control) {
      throw new Error('rename control not found');
    }
    act(() => {
      (control.props.onPress as () => void)();
    });

    const modal = renderer.root.findAll(node => String(node.type) === 'RenameModal')[0];
    expect(modal?.props).toMatchObject({
      initialValue: longName,
      maxLength: ORGANIZATION_NAME_MAX_LENGTH,
    });
    unmount();
  });

  it('hides the control for a non-billing member while the screen still renders', async () => {
    boundary.role = 'member';

    const { renderer, unmount } = await renderHub();

    expect(findRenameControl(renderer.root)).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'KvRow').length).toBeGreaterThan(0);
    unmount();
  });
});

describe('Organization hub Kilo Pass placeholder', () => {
  const loadingState = {
    subtitle: 'Loading…',
    attention: false,
    tone: 'default',
    action: 'none',
    actionLabel: null,
    accessibilityHint: null,
    loading: true,
  } as const;

  function skeletonClasses(root: TestRenderer.ReactTestInstance): string[] {
    return root
      .findAll(node => String(node.type) === 'Skeleton')
      .map(node => String(node.props.className));
  }

  function subtitleNode(root: TestRenderer.ReactTestInstance, subtitle = 'Not subscribed') {
    return root.findAll(
      node => String(node.type) === 'Text' && node.props.children === subtitle
    )[0];
  }

  it('tells assistive tech the row is busy and holds its press while the summary loads', async () => {
    function kiloPassRow(root: TestRenderer.ReactTestInstance) {
      const row = root
        .findAll(node => String(node.type) === 'Pressable')
        .find(node => String(node.props.accessibilityLabel).startsWith(i18n.t('kiloPass.title')));
      if (!row) {
        throw new Error('Kilo Pass row missing');
      }
      return row;
    }

    kiloPassRowState.current = { ...loadingState };
    const loading = await renderHub();
    // A settled row announces itself idle; while the summary loads the same
    // control is busy and refuses the press, because the page behind it has no
    // read to show yet.
    expect(kiloPassRow(loading.renderer.root).props.accessibilityState).toEqual({
      busy: true,
      disabled: true,
    });
    expect(kiloPassRow(loading.renderer.root).props.disabled).toBe(true);
    loading.unmount();

    kiloPassRowState.current = { ...loadingState, loading: false, subtitle: 'Not subscribed' };
    const settled = await renderHub();
    expect(kiloPassRow(settled.renderer.root).props.accessibilityState).toEqual({
      busy: false,
      disabled: false,
    });
    expect(kiloPassRow(settled.renderer.root).props.disabled).toBe(false);
    settled.unmount();
  });

  it('renders the loading bar on the subtitle line box, not above it', async () => {
    // Compile the box the subtitle actually lays out, from the class the screen
    // renders, then the bar's. Both go through the installed Tailwind and
    // react-native-css compilers, so this is the box the emulator paints rather
    // than a hand-written utility map. `h-3` (10.5dp) fails here: it drops the
    // text block below the 30dp icon tile and the whole row with it.
    kiloPassRowState.current = { ...loadingState, loading: false, subtitle: 'Not subscribed' };
    const loaded = await renderHub();
    const subtitleClass = String(subtitleNode(loaded.renderer.root)?.props.className);
    loaded.unmount();

    kiloPassRowState.current = { ...loadingState };
    const loading = await renderHub();
    const bar = skeletonClasses(loading.renderer.root)[0];
    loading.unmount();

    // `text-xs` carries a unitless line height (`calc(1 / 0.75)`), so its line
    // box is that multiple of the font size; both halves compile through the
    // installed Tailwind and react-native-css compilers, and the product is the
    // 14dp the emulator measures for a loaded subtitle. `h-3` (10.5dp) fails
    // here: it drops the text block below the 30dp icon tile and the row with it.
    const fontSize = await compiledLengthDp(subtitleClass, 'fontSize');
    const leading = await compiledLengthDp(subtitleClass, 'lineHeight');
    const lineBox = Math.round(fontSize * leading);
    // 1 rem at this app's 14-point rem: the height the row keeps in both states.
    expect(lineBox).toBe(14);

    if (bar === undefined) {
      throw new Error('Kilo Pass placeholder missing');
    }
    expect(Math.round(await compiledLengthDp(bar, 'height'))).toBe(lineBox);
  });

  it('paints the bar in the token that differs from the card it sits on', async () => {
    kiloPassRowState.current = { ...loadingState };

    const { renderer, unmount } = await renderHub();
    const classes = skeletonClasses(renderer.root)[0] ?? '';
    const tokens = classes.split(/\s+/).filter(Boolean);

    // `skeleton-fill` matches the `bg-secondary` row card in the light palette,
    // so the default bar drew nothing on this screen.
    expect(tokens).toContain('bg-muted-soft');
    expect(tokens).not.toContain('bg-muted');

    unmount();
  });

  it('swaps the bar for the status line once the summary resolves', async () => {
    kiloPassRowState.current = {
      subtitle: 'Not subscribed',
      attention: false,
      tone: 'muted',
      action: 'none',
      actionLabel: null,
      accessibilityHint: null,
      loading: false,
    };

    const { renderer, unmount } = await renderHub();

    expect(skeletonClasses(renderer.root)).toHaveLength(0);
    const subtitle = renderer.root.findAll(
      node => String(node.type) === 'Text' && node.props.children === 'Not subscribed'
    );
    expect(subtitle).toHaveLength(1);
    expect(String(subtitle[0]?.props.className)).toContain('text-xs');

    unmount();
  });

  it('guards the theme tokens: bg-muted collides with the card, bg-muted-soft does not', () => {
    const css = readFileSync(new URL('../../global.css', import.meta.url), 'utf8');
    const values = (name: string) =>
      [...css.matchAll(new RegExp(`--${name}:\\s*([^;]+);`, 'g'))].map(match =>
        (match[1] ?? '').trim().toLowerCase()
      );
    const secondary = values('secondary');
    const muted = values('muted');
    const mutedSoft = values('muted-soft');

    // Both theme blocks are present.
    expect(secondary.length).toBeGreaterThanOrEqual(2);
    expect(muted).toHaveLength(secondary.length);
    expect(mutedSoft).toHaveLength(secondary.length);
    // The collision that made the default bar invisible on the organization
    // card, pinned so the token assertions above stay meaningful.
    expect(muted).toEqual(secondary);
    for (const [index, soft] of mutedSoft.entries()) {
      expect(soft).not.toBe(secondary[index]);
    }
  });
});

describe('Organization hub settings availability', () => {
  it.each(['offline', 'failed'] as const)('retries unavailable settings when %s', async state => {
    // Both arms are the same unavailable read (no payload behind a failure);
    // they differ only in the committed connectivity the offline wording reads.
    membersQuery.data = undefined;
    membersQuery.isError = true;
    connectivity.value = state === 'offline' ? 'offline' : 'online';
    const { renderer, unmount } = await renderHub();
    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.icon === 'Bell');
    if (!row) {
      throw new Error('Low-balance row missing');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(membersQuery.refetch).toHaveBeenCalledOnce();
    expect(routerPush).not.toHaveBeenCalled();
    unmount();
  });

  it('names the connection on a confirmed-offline device with no membership payload', async () => {
    membersQuery.data = undefined;
    membersQuery.isError = true;
    connectivity.value = 'offline';
    const { renderer, unmount } = await renderHub();
    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.icon === 'Bell');
    if (!row) {
      throw new Error('Low-balance row missing');
    }
    // The offline wording reads the committed connectivity state now; the read
    // itself settles (`SETTLE_WHILE_OFFLINE`), so the failure is the trigger.
    expect(row.props.subtitle).toBe(i18n.t('queryError.offlineTitle'));
    unmount();
  });

  it('opens configuration with cached settings during a failed refetch', async () => {
    membersQuery.data = { parent_organization_id: null, settings: { minimum_balance: 15 } };
    membersQuery.isError = true;
    const { renderer, unmount } = await renderHub();
    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.icon === 'Bell');
    if (!row) {
      throw new Error('Low-balance row missing');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/low-balance-alert'
    );
    expect(membersQuery.refetch).not.toHaveBeenCalled();
    unmount();
  });
});

describe('Organization hub billing card while its data loads', () => {
  function bellRow(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root.findAllByType('ConfigureRow').find(node => node.props.icon === 'Bell');
  }

  it('keeps every row from the first frame and reserves the subtitle line', async () => {
    const hub = await renderHub();
    expect(bellRow(hub.renderer)?.props.subtitle).toBe(i18n.t('common.off'));
    expect(bellRow(hub.renderer)?.props.subtitlePlaceholder).toBeUndefined();
    // The name is set in every state, so the node it produces changes with the
    // state instead of keeping the name it had while the value loaded.
    expect(bellRow(hub.renderer)?.props.accessibilityLabel).toBe(
      `${i18n.t('organization.lowBalanceAlert.title')}. ${i18n.t('common.off')}`
    );
    expect(kiloPassQuery.enabled.at(-1)).toBe(true);
    hub.unmount();

    membersQuery.data = undefined;
    const loading = await renderHub();
    // The Kilo Pass row used to appear only once the membership payload arrived.
    expect(loading.renderer.root.findAllByType('KiloPassIcon')).not.toEqual([]);
    // Loading copy is not a subtitle; the row reserves its settled line instead.
    expect(bellRow(loading.renderer)?.props.subtitle).toBeUndefined();
    expect(bellRow(loading.renderer)?.props.subtitlePlaceholder).toBeTruthy();
    // The placeholder has no text, so the row's name carries the loading state;
    // a reader hears the title and the cue instead of the bare title.
    expect(bellRow(loading.renderer)?.props.accessibilityLabel).toBe(
      `${i18n.t('organization.lowBalanceAlert.title')}. ${i18n.t('common.loading')}`
    );
    loading.unmount();

    // A failed membership read names the failure and the retry the row shows,
    // so the name never disagrees with the row it describes.
    membersQuery.isError = true;
    const failed = await renderHub();
    expect(bellRow(failed.renderer)?.props.accessibilityLabel).toBe(
      `${i18n.t('organization.lowBalanceAlert.title')}. ${i18n.t('common.somethingWentWrong')}. ${i18n.t('common.retry')}`
    );
    failed.unmount();
    membersQuery.isError = false;

    // A list payload persisted before the parent link existed is unknown, not a
    // child, so the row is still there from the first frame.
    boundary.parentOrganizationId = undefined;
    const upgraded = await renderHub();
    expect(upgraded.renderer.root.findAllByType('KiloPassIcon')).not.toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    upgraded.unmount();

    // Either payload saying "child" removes the row and keeps the parent-only
    // summary query off.
    boundary.parentOrganizationId = 'org-parent';
    membersQuery.data = { parent_organization_id: null, settings: {} };
    const child = await renderHub();
    expect(child.renderer.root.findAllByType('KiloPassIcon')).toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    child.unmount();

    boundary.parentOrganizationId = undefined;
    membersQuery.data = { parent_organization_id: 'org-parent', settings: {} };
    const cachedChild = await renderHub();
    expect(cachedChild.renderer.root.findAllByType('KiloPassIcon')).toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    cachedChild.unmount();

    // A list entry that persisted "top-level" before the organization was moved
    // under a parent loses to the membership payload's parent id, instead of
    // summoning the parent-only summary until the list refetches.
    boundary.parentOrganizationId = null;
    membersQuery.data = { parent_organization_id: 'org-parent', settings: {} };
    const movedChild = await renderHub();
    expect(movedChild.renderer.root.findAllByType('KiloPassIcon')).toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    movedChild.unmount();

    // A `null` from the membership payload alone confirms a top-level entry
    // whose list entry predates the field, so its row settles without a refetch.
    boundary.parentOrganizationId = undefined;
    membersQuery.data = { parent_organization_id: null, settings: {} };
    const settled = await renderHub();
    expect(settled.renderer.root.findAllByType('KiloPassIcon')).not.toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(true);
    settled.unmount();
  });

  it('waits for the membership payload before asking for the parent-only summary', async () => {
    // A persisted list entry still says "top-level" while the organization has
    // since been moved under a parent, so the summary must not fire on that
    // cached value: the membership payload decides.
    membersQuery.data = undefined;
    const pending = await renderHub();
    expect(pending.renderer.root.findAllByType('KiloPassIcon')).not.toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    pending.unmount();

    membersQuery.data = { parent_organization_id: 'org-parent', settings: {} };
    const child = await renderHub();
    expect(child.renderer.root.findAllByType('KiloPassIcon')).toEqual([]);
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    child.unmount();

    membersQuery.data = { parent_organization_id: null, settings: {} };
    const topLevel = await renderHub();
    expect(kiloPassQuery.enabled.at(-1)).toBe(true);
    topLevel.unmount();
  });

  it('offers the membership retry when the row cannot learn its parent link', async () => {
    boundary.parentOrganizationId = undefined;
    membersQuery.data = undefined;
    membersQuery.isError = true;
    const { renderer, unmount } = await renderHub();

    const row = renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .find(node => String(node.props.accessibilityLabel).startsWith(i18n.t('kiloPass.title')));
    if (!row) {
      throw new Error('Kilo Pass row missing');
    }
    // The retryable state, not the placeholder that would never settle.
    expect(row.props.accessibilityLabel).toBe(
      `${i18n.t('kiloPass.title')}. ${i18n.t('organization.kiloPass.couldNotLoadStatus')}. ${i18n.t('common.retry')}`
    );
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(membersQuery.refetch).toHaveBeenCalledOnce();
    expect(kiloPassQuery.enabled.at(-1)).toBe(false);
    unmount();
  });
});

describe('Organization hub integrations row', () => {
  it('opens the app integrations screen with the organization scope', async () => {
    const { renderer, unmount } = await renderHub();

    // One row: the web page that showed the organization's integrations is
    // gone, and this row opens the app's own screen for the same scope.
    const rows = renderer.root
      .findAllByType('ConfigureRow')
      .filter(node => node.props.icon === 'Plug');
    expect(rows.map(node => node.props.title)).toEqual([i18n.t('integrations.title')]);

    const [row] = rows;
    if (row === undefined) {
      throw new Error('the hub shows the integrations row');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/integrations?org=org-1');
    expect(openExternalUrlMock).not.toHaveBeenCalled();
    unmount();
  });
});

describe('Organization hub settings-on-the-web group', () => {
  function headings(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root
      .findAllByType('Text')
      .filter(node => node.props.children === i18n.t('organization.settingsOnWeb.title'));
  }

  it('paints the heading for a member, whose remaining destination is the shell SSO card', async () => {
    boundary.role = 'member';
    boundary.plan = 'enterprise';

    const { renderer, unmount } = await renderHub();

    // Every in-app row is still out of this group, but the SSO card is the
    // shell's own page and carries no billing gate, so the group has a row.
    expect(headings(renderer)).toHaveLength(1);
    const titles = renderer.root
      .findAllByType('ConfigureRow')
      .map(node => String(node.props.title));
    expect(titles).toContain(i18n.t('organization.settingsOnWeb.ssoAndDomain'));
    unmount();
  });

  it('keeps the heading on enterprise, where the SSO card is the destination', async () => {
    // SSO and domain is the enterprise dashboard card the shell hosts, so the
    // group exists exactly where that card does.
    boundary.plan = 'enterprise';
    const { renderer, unmount } = await renderHub();

    expect(headings(renderer)).toHaveLength(1);
    unmount();
  });

  it('paints the heading for a member on teams, whose card the app shell owns', async () => {
    // A teams dashboard shows data collection where enterprise shows providers
    // and models, and the app shell owns that card, so the plan gate keeps the
    // row and the group names it.
    boundary.role = 'member';

    const { renderer, unmount } = await renderHub();

    expect(headings(renderer)).toHaveLength(1);
    const titles = renderer.root
      .findAllByType('ConfigureRow')
      .map(node => String(node.props.title));
    expect(titles).toContain(i18n.t('organization.settingsOnWeb.dataCollection'));
    unmount();
  });

  it('lists no row for the removed sub-organization areas', async () => {
    const { renderer, unmount } = await renderHub();

    // The two areas are gone from the hub and open nothing: neither a web page
    // nor a replacement screen stands in for them.
    const titles = renderer.root
      .findAllByType('ConfigureRow')
      .map(node => String(node.props.title));
    expect(titles).not.toContain('Sub-organizations');
    expect(titles).not.toContain('Distribute funds');
    unmount();
  });

  it('opens request logs natively instead of the web page', async () => {
    const { renderer, unmount } = await renderHub();

    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.title === i18n.t('organization.settingsOnWeb.requestLogs'));
    if (row === undefined) {
      throw new Error('the hub shows the request logs row');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/request-logs');
    // The row draws the screen's own glyph through the direction-aware wrapper,
    // so the card's request-logs icon mirrors with the empty state in RTL.
    expect(row.props.icon).toBe('DirectionalLogs');
    expect(openExternalUrlMock).not.toHaveBeenCalled();
    unmount();
  });
});

describe('Organization hub billing row', () => {
  it('opens the billing screen of the organization the hub shows', async () => {
    const { renderer, unmount } = await renderHub();

    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.icon === 'CreditCard');
    if (row === undefined) {
      throw new Error('the hub shows the billing row for a billing role');
    }
    act(() => {
      (row.props.onPress as () => void)();
    });
    // The billing screen reads its organization from the query, so the row
    // keeps the organization this hub was opened for.
    expect(routerPush).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/billing?org=org-1'
    );
    unmount();
  });
});

describe('Organization hub settings rows on the app shell', () => {
  const rowTitled = (renderer: TestRenderer.ReactTestRenderer, title: string) => {
    const row = renderer.root
      .findAllByType('ConfigureRow')
      .find(node => node.props.title === title);
    if (row === undefined) {
      throw new Error(`the hub shows the "${title}" row`);
    }
    return row;
  };

  it('hands the SSO card off to its shell page', async () => {
    boundary.plan = 'enterprise';
    const { renderer, unmount } = await renderHub();

    const title = i18n.t('organization.settingsOnWeb.ssoAndDomain');
    act(() => {
      (rowTitled(renderer, title).props.onPress as () => void)();
    });

    // The card lives on the dashboard the shell owns, so the row may not open
    // the full-web organization page.
    expect(openAppShellHandoffMock).toHaveBeenCalledWith(
      { page: 'organization-sso', organizationId: 'org-1' },
      { label: title }
    );
    expect(openExternalUrlMock).not.toHaveBeenCalled();
    unmount();
  });

  it('hands the data-collection card off to its shell page', async () => {
    const { renderer, unmount } = await renderHub();

    const title = i18n.t('organization.settingsOnWeb.dataCollection');
    act(() => {
      (rowTitled(renderer, title).props.onPress as () => void)();
    });

    expect(openAppShellHandoffMock).toHaveBeenCalledWith(
      { page: 'organization-data-collection', organizationId: 'org-1' },
      { label: title }
    );
    expect(openExternalUrlMock).not.toHaveBeenCalled();
    unmount();
  });
});

describe('Organization hub Kilo Pass icon tile', () => {
  /** The tile's own classes: the View that holds the Kilo Pass glyph. */
  function tileClass(root: TestRenderer.ReactTestInstance): string {
    const icon = root.findAllByType('KiloPassIcon')[0];
    if (icon === undefined) {
      throw new Error('Kilo Pass icon missing');
    }
    const tile = icon.parent;
    if (tile === null) {
      throw new Error('Kilo Pass tile missing');
    }
    return String(tile.props.className);
  }

  // The row stands beside ConfigureRows that carry no tone, so it takes the
  // shared neutral tile; a hue hashed from its title would put one accent in a
  // settings list. Attention is the only state that earns a tone.
  it('takes the neutral tile when the row needs no attention, never a hashed hue', async () => {
    kiloPassRowState.current = {
      subtitle: 'Not subscribed',
      attention: false,
      tone: 'muted',
      action: 'none',
      actionLabel: 'Set up',
      accessibilityHint: 'Opens Kilo Pass setup on web.',
      loading: false,
    };
    const { renderer, unmount } = await renderHub();

    const tokens = tileClass(renderer.root).split(/\s+/).filter(Boolean);
    expect(tokens).toContain('bg-hair-soft');
    expect(tokens).toContain('border-border');
    expect(tokens.filter(token => token.startsWith('bg-agent-'))).toEqual([]);
    unmount();
  });

  it('keeps the warn tile for the attention state', async () => {
    kiloPassRowState.current = {
      subtitle: 'Could not load status',
      attention: true,
      tone: 'warn',
      action: 'retry',
      actionLabel: 'Retry',
      accessibilityHint: 'Retries loading Kilo Pass status.',
      loading: false,
    };
    const { renderer, unmount } = await renderHub();

    const tokens = tileClass(renderer.root).split(/\s+/).filter(Boolean);
    expect(tokens).toContain('bg-warn-tile-bg');
    expect(tokens).toContain('border-warn-tile-border');
    unmount();
  });
});

describe('Organization hub company domain', () => {
  function companyDomainRow(renderer: TestRenderer.ReactTestRenderer) {
    const row = renderer.root
      .findAllByType('KvRow')
      .find(node => node.props.label === i18n.t('organization.companyDomain.label'));
    if (!row) {
      throw new Error('company domain row not rendered');
    }
    return row;
  }

  function companyDomainSheet(renderer: TestRenderer.ReactTestRenderer) {
    const sheet = renderer.root.findAllByType('CompanyDomainSheet')[0];
    if (!sheet) {
      throw new Error('company domain sheet not rendered');
    }
    return sheet;
  }

  it('shows the stored domain to every member with no edit affordance for a member', async () => {
    boundary.role = 'member';
    membersQuery.data = {
      parent_organization_id: null,
      settings: {},
      company_domain: 'acme.com',
    };

    const { renderer, unmount } = await renderHub();

    const row = companyDomainRow(renderer);
    expect(row.props.value).toBe('acme.com');
    expect(row.props.onPress).toBeUndefined();
    expect(row.props.trailing).toBeUndefined();
    expect(row.props.disabled).toBeUndefined();
    expect(companyDomainSheet(renderer).props.visible).toBe(false);
    unmount();
  });

  it('shows Not set when the organization stores no domain', async () => {
    const { renderer, unmount } = await renderHub();

    const row = companyDomainRow(renderer);
    expect(row.props.value).toBe(i18n.t('codeReviewer.overview.notSet'));
    expect(row.props.valueTone).toBe('muted');
    unmount();
  });

  it('reserves a Skeleton in the value slot while the membership payload loads', async () => {
    membersQuery.data = undefined;
    membersQuery.isError = false;

    const { renderer, unmount } = await renderHub();

    const row = companyDomainRow(renderer);
    expect(isValidElement(row.props.valueContent as ReactNode)).toBe(true);
    expect((row.props.valueContent as { type?: string }).type).toBe('Skeleton');
    expect(row.props.onPress).toBeUndefined();
    unmount();
  });

  it('shows the offline-aware error and retries the membership read', async () => {
    membersQuery.data = undefined;
    membersQuery.isError = true;
    connectivity.value = 'offline';

    const { renderer, unmount } = await renderHub();

    const row = companyDomainRow(renderer);
    expect(row.props.value).toBe(i18n.t('queryError.offlineTitle'));
    expect(typeof row.props.onPress).toBe('function');
    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(membersQuery.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('shows the generic membership failure when the device is online', async () => {
    membersQuery.data = undefined;
    membersQuery.isError = true;
    connectivity.value = 'online';

    const { renderer, unmount } = await renderHub();

    expect(companyDomainRow(renderer).props.value).toBe(i18n.t('common.somethingWentWrong'));
    unmount();
  });

  it('opens the edit sheet for a billing role and submits the cleared or changed value', async () => {
    membersQuery.data = {
      parent_organization_id: null,
      settings: {},
      company_domain: 'acme.com',
    };

    const { renderer, unmount } = await renderHub();
    const row = companyDomainRow(renderer);
    expect(typeof row.props.onPress).toBe('function');
    expect(row.props.trailing).toBeDefined();
    act(() => {
      (row.props.onPress as () => void)();
    });

    const sheet = companyDomainSheet(renderer);
    expect(sheet.props).toMatchObject({
      visible: true,
      storedDomain: 'acme.com',
      planEnded: false,
      pending: false,
      errorMessage: null,
    });

    act(() => {
      (sheet.props.onSubmit as (value: string | null) => void)('new.example');
    });
    expect(companyDomainMutation.mutate).toHaveBeenCalledWith(
      { company_domain: 'new.example' },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
    const options = companyDomainMutation.mutate.mock.calls[0]?.[1] as
      | { onSuccess?: () => void }
      | undefined;
    act(() => {
      options?.onSuccess?.();
    });
    expect(companyDomainSheet(renderer).props.visible).toBe(false);
    unmount();
  });

  it('passes the mutation error into the sheet and clears it when closing', async () => {
    membersQuery.data = {
      parent_organization_id: null,
      settings: {},
      company_domain: 'acme.com',
    };
    companyDomainMutation.isError = true;
    companyDomainMutation.error = new Error('boom');
    companyDomainMutation.isPending = true;

    const { renderer, unmount } = await renderHub();
    const row = companyDomainRow(renderer);
    act(() => {
      (row.props.onPress as () => void)();
    });
    const sheet = companyDomainSheet(renderer);
    expect(sheet.props.errorMessage).toBe(i18n.t('common.somethingWentWrong'));
    expect(sheet.props.pending).toBe(true);
    act(() => {
      (sheet.props.onDraftChange as () => void)();
    });
    expect(companyDomainMutation.reset).toHaveBeenCalledOnce();
    act(() => {
      (sheet.props.onClose as () => void)();
    });
    expect(companyDomainMutation.reset).toHaveBeenCalledTimes(2);
    expect(companyDomainSheet(renderer).props.visible).toBe(false);
    unmount();
  });

  it('keeps the row disabled and the sheet closed when the plan has ended', async () => {
    boundary.role = 'owner';
    boundary.isTrialExpiredForEnforcement = true;
    membersQuery.data = {
      parent_organization_id: null,
      settings: {},
      company_domain: 'acme.com',
    };

    const { renderer, unmount } = await renderHub();

    const row = companyDomainRow(renderer);
    expect(row.props.disabled).toBe(true);
    expect(row.props.onPress).toBeUndefined();
    expect(row.props.trailing).toBeUndefined();
    expect(companyDomainSheet(renderer).props.visible).toBe(false);
    unmount();
  });
});
