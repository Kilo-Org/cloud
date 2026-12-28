/**
 * Pure usage-scope selection contracts. The picker, the usage hook and the
 * breakdown URL all share these helpers so a selection resolves to the same
 * query inputs and clamps the same way everywhere.
 */

type PersonalUsageScope = {
  kind: 'personal';
  /** True when the personal scope includes organization usage (`include-orgs`). */
  includeOrgs?: boolean;
  /** One direct organization membership selected inside personal context. */
  organizationId?: string;
};

type OrganizationUsageScope = {
  kind: 'organization';
  organizationId: string;
  orgWide: boolean;
};

type AllOrganizationsUsageScope = {
  kind: 'all-organizations';
  organizationIds: string[];
};

export type UsageScope = PersonalUsageScope | OrganizationUsageScope | AllOrganizationsUsageScope;

/** Scopes a compute-charges request can target; the all-orgs aggregate has no single organization. */
export type SingleOrganizationUsageScope = Exclude<UsageScope, AllOrganizationsUsageScope>;

export type UsageScopeOrganization = Readonly<{
  organizationId: string;
  organizationName: string;
}>;

type UsageScopeChoice = Readonly<{
  value: string;
  organizationName?: string;
}>;

export const PERSONAL_VIEW_PERSONAL_ONLY = 'personal-only';
export const PERSONAL_VIEW_ALL_USAGE = 'all-usage';
export const ORG_SCOPE_SELF = 'self';
export const ORG_SCOPE_ALL_ORGS = 'all-orgs';

export type ResolveOrgUsageScopeOptions = Readonly<{
  pageOrganizationId: string;
  pageOrganizationName?: string;
  children: readonly UsageScopeOrganization[];
  /** Only owner and billing_manager roles may select expanded org scopes. */
  isOrgAdmin: boolean;
}>;

function hasMembership(
  organizations: readonly UsageScopeOrganization[],
  organizationId: string
): boolean {
  return organizations.some(organization => organization.organizationId === organizationId);
}

/**
 * Clamps a personal-context selection to an option the caller may pick. The
 * built-in "All Usage" choice needs at least one membership; a stale or removed
 * organization id falls back to personal-only.
 */
export function resolvePersonalScopeSelection(
  selection: string | undefined,
  organizations: readonly UsageScopeOrganization[]
): string {
  if (organizations.length === 0) {
    return PERSONAL_VIEW_PERSONAL_ONLY;
  }
  if (selection === PERSONAL_VIEW_ALL_USAGE) {
    return selection;
  }
  if (
    selection !== undefined &&
    selection !== PERSONAL_VIEW_PERSONAL_ONLY &&
    hasMembership(organizations, selection)
  ) {
    return selection;
  }
  return PERSONAL_VIEW_PERSONAL_ONLY;
}

export function personalUsageScopeForSelection(
  selection: string | undefined,
  organizations: readonly UsageScopeOrganization[]
): PersonalUsageScope {
  const resolved = resolvePersonalScopeSelection(selection, organizations);
  if (resolved === PERSONAL_VIEW_PERSONAL_ONLY) {
    return { kind: 'personal' };
  }
  if (resolved === PERSONAL_VIEW_ALL_USAGE) {
    return { kind: 'personal', includeOrgs: true };
  }
  return { kind: 'personal', includeOrgs: true, organizationId: resolved };
}

/** Personal scope choices: Personal, each direct organization, then All Usage. */
export function personalScopeChoices(
  organizations: readonly UsageScopeOrganization[]
): UsageScopeChoice[] {
  if (organizations.length === 0) {
    return [];
  }
  return [
    { value: PERSONAL_VIEW_PERSONAL_ONLY },
    ...organizations.map(organization => ({
      value: organization.organizationId,
      organizationName: organization.organizationName,
    })),
    { value: PERSONAL_VIEW_ALL_USAGE },
  ];
}

/**
 * Clamps an organization-context selection. Non-admins always stay on their
 * own usage; an unknown, removed or unauthorized admin selection falls back to
 * the page organization.
 */
export function resolveOrgUsageScope(
  selection: string | undefined,
  {
    pageOrganizationId,
    children,
    isOrgAdmin,
  }: Pick<ResolveOrgUsageScopeOptions, 'pageOrganizationId' | 'children' | 'isOrgAdmin'>
): string {
  if (!isOrgAdmin) {
    return ORG_SCOPE_SELF;
  }
  if (selection === ORG_SCOPE_SELF) {
    return ORG_SCOPE_SELF;
  }
  if (selection === ORG_SCOPE_ALL_ORGS) {
    return children.length > 0 ? ORG_SCOPE_ALL_ORGS : pageOrganizationId;
  }
  if (selection === pageOrganizationId) {
    return pageOrganizationId;
  }
  if (selection !== undefined && children.some(child => child.organizationId === selection)) {
    return selection;
  }
  return pageOrganizationId;
}

/** Org-context picker choices; non-admins get only their own usage, with no expanded options. */
export function orgScopeOptions(options: ResolveOrgUsageScopeOptions): UsageScopeChoice[] {
  const choices: UsageScopeChoice[] = [{ value: ORG_SCOPE_SELF }];
  if (!options.isOrgAdmin) {
    return choices;
  }
  if (options.children.length > 0) {
    choices.push({ value: ORG_SCOPE_ALL_ORGS });
  }
  choices.push({
    value: options.pageOrganizationId,
    ...(options.pageOrganizationName === undefined
      ? {}
      : { organizationName: options.pageOrganizationName }),
  });
  for (const child of options.children) {
    if (child.organizationId !== options.pageOrganizationId) {
      choices.push({
        value: child.organizationId,
        organizationName: child.organizationName,
      });
    }
  }
  return choices;
}

export function orgUsageScopeForSelection(
  selection: string | undefined,
  options: ResolveOrgUsageScopeOptions
): OrganizationUsageScope | AllOrganizationsUsageScope {
  const resolved = resolveOrgUsageScope(selection, options);
  if (resolved === ORG_SCOPE_ALL_ORGS) {
    const ids = [
      ...new Set([
        options.pageOrganizationId,
        ...options.children
          .map(child => child.organizationId)
          .filter(id => id !== options.pageOrganizationId),
      ]),
    ];
    return { kind: 'all-organizations', organizationIds: ids };
  }
  if (resolved === ORG_SCOPE_SELF) {
    return {
      kind: 'organization',
      organizationId: options.pageOrganizationId,
      orgWide: false,
    };
  }
  return { kind: 'organization', organizationId: resolved, orgWide: true };
}

type UsageScopeQueryInput = Readonly<{
  organizationId?: string;
  organizationIds?: string[];
  personalScope: 'personal-only' | 'include-orgs';
  viewAs: 'self' | 'org-wide';
}>;

/** The scope fragment shared by the analytics dashboard, table and breakdown inputs. */
export function usageScopeQueryInput(scope: UsageScope): UsageScopeQueryInput {
  if (scope.kind === 'personal') {
    if (scope.organizationId !== undefined) {
      return {
        organizationId: scope.organizationId,
        personalScope: 'include-orgs',
        viewAs: 'self',
      };
    }
    return {
      personalScope: scope.includeOrgs === true ? 'include-orgs' : 'personal-only',
      viewAs: 'self',
    };
  }
  if (scope.kind === 'all-organizations') {
    return {
      organizationIds: [...scope.organizationIds],
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
    };
  }
  return {
    organizationId: scope.organizationId,
    personalScope: 'include-orgs',
    viewAs: scope.orgWide ? 'org-wide' : 'self',
  };
}

type UsageScopeCoverageInput = Readonly<{
  organizationId?: string;
  organizationIds?: string[];
}>;

/** The coverage query input for a scope; `organizationIds` never carries `organizationId`. */
export function usageScopeCoverageInput(scope: UsageScope): UsageScopeCoverageInput | undefined {
  if (scope.kind === 'personal') {
    return scope.organizationId === undefined
      ? undefined
      : { organizationId: scope.organizationId };
  }
  if (scope.kind === 'all-organizations') {
    return { organizationIds: [...scope.organizationIds] };
  }
  return { organizationId: scope.organizationId };
}

/**
 * Whether the scope includes other users, enabling the user filter dimension.
 * The all-organizations aggregate spans several membership lists with no label
 * lookup wired here, so it keeps the user dimension off rather than showing raw
 * user ids.
 */
export function scopeIncludesUserDimension(scope: UsageScope): boolean {
  return scope.kind === 'organization' && scope.orgWide;
}

/**
 * Whether the scope reports aggregate usage across an organization or several,
 * which shows the Active users summary tile without enabling user filters.
 */
export function isOrgWideUsageScope(scope: UsageScope): boolean {
  return scope.kind === 'all-organizations' || (scope.kind === 'organization' && scope.orgWide);
}

/** The single organization whose members label user filters, when one applies. */
export function singleOrgIdForUserLabels(scope: UsageScope): string | null {
  return scope.kind === 'organization' && scope.orgWide ? scope.organizationId : null;
}

/** The breakdown URL `scope` token for a personal-context scope. */
export function personalSelectionToken(scope: PersonalUsageScope): string | undefined {
  if (scope.organizationId !== undefined) {
    return scope.organizationId;
  }
  return scope.includeOrgs === true ? PERSONAL_VIEW_ALL_USAGE : undefined;
}

/** The breakdown URL `scope` token for an organization-context scope. */
export function orgSelectionToken(
  scope: OrganizationUsageScope | AllOrganizationsUsageScope,
  pageOrganizationId: string
): string | undefined {
  if (scope.kind === 'all-organizations') {
    return ORG_SCOPE_ALL_ORGS;
  }
  if (!scope.orgWide) {
    return ORG_SCOPE_SELF;
  }
  return scope.organizationId === pageOrganizationId ? undefined : scope.organizationId;
}
