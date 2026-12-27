/* eslint-disable max-lines -- the model access rules share this pure model module with the member selection and draft contract */
/**
 * The group form's rules, apart from the screen so they can be tested without a
 * renderer: the metadata bounds the server enforces
 * (`OrganizationGroupMetadataSchema`), the model access policy conversion, and
 * the member selection's add/remove rules.
 */

import {
  getOrganizationGroupNameError,
  ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH,
  ORGANIZATION_GROUP_NAME_MAX_LENGTH,
  type OrganizationGroupNameError,
} from '@kilocode/app-shared/organizations';
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderIds } from '@kilocode/app-shared/organizations/model-access-providers';
import * as z from 'zod';

import { type OrgGroup, type OrgGroupModelAccessPolicy } from '@/lib/hooks/use-org-groups-queries';

/** `OrganizationGroupMetadataSchema.name` bound, and the field's `maxLength`. */
export const ORG_GROUP_NAME_MAX_LENGTH = ORGANIZATION_GROUP_NAME_MAX_LENGTH;

/** `OrganizationGroupMetadataSchema.description` bound, and the field's `maxLength`. */
export const ORG_GROUP_DESCRIPTION_MAX_LENGTH = ORGANIZATION_GROUP_DESCRIPTION_MAX_LENGTH;

/** The longest member search query the server accepts. */
export const ORG_GROUP_MEMBER_SEARCH_MAX_LENGTH = 100;

/** How long a typed member search waits before asking the server. */
export const ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS = 300;

/** The narrow member row the group picker renders. */
export type OrgGroupMemberOption = Readonly<{
  id: string;
  name: string;
  email: string;
}>;

/** Trim and clamp a member search query to the server's accepted bound. */
export function normalizeOrgGroupMemberSearchQuery(query: string): string {
  return query.trim().slice(0, ORG_GROUP_MEMBER_SEARCH_MAX_LENGTH);
}

/** The group's model access mode, with `default` meaning no group policy. */
export type OrgGroupModelAccessMode = 'default' | 'all' | 'none' | 'selected';

/** A group's model access draft: the mode and, when selected, its allow lists. */
export type OrgGroupModelAccessDraft = {
  mode: OrgGroupModelAccessMode;
  modelAllowList: readonly string[];
  providerAllowList: readonly string[];
};

const DEFAULT_MODEL_ACCESS: OrgGroupModelAccessDraft = {
  mode: 'default',
  modelAllowList: [],
  providerAllowList: [],
};

function sortedUniqueModels(ids: readonly string[]): string[] {
  return [...new Set(ids.map(id => normalizeModelId(id)).filter(id => id.length > 0))].sort(
    (a, b) => a.localeCompare(b)
  );
}

function sortedUniqueProviders(slugs: readonly string[]): string[] {
  return [...new Set(normalizeInferenceProviderIds(slugs))].sort((a, b) => a.localeCompare(b));
}

/** Normalize a draft's mode and, when selected, its allow lists. */
export function canonicalOrgGroupModelAccessDraft(
  draft: OrgGroupModelAccessDraft
): OrgGroupModelAccessDraft {
  if (draft.mode !== 'selected') {
    return { mode: draft.mode, modelAllowList: [], providerAllowList: [] };
  }
  return {
    mode: 'selected',
    modelAllowList: sortedUniqueModels(draft.modelAllowList),
    providerAllowList: sortedUniqueProviders(draft.providerAllowList),
  };
}

function normalizedModelIds(ids: readonly string[]): Set<string> {
  const normalized = new Set<string>();
  for (const id of ids) {
    const value = normalizeModelId(id);
    if (value.length > 0) {
      normalized.add(value);
    }
  }
  return normalized;
}

function sameSet(first: ReadonlySet<string>, second: ReadonlySet<string>): boolean {
  if (first.size !== second.size) {
    return false;
  }
  for (const value of second) {
    if (!first.has(value)) {
      return false;
    }
  }
  return true;
}

function sameModelAccess(
  first: OrgGroupModelAccessDraft,
  second: OrgGroupModelAccessDraft
): boolean {
  if (first.mode !== second.mode) {
    return false;
  }
  if (first.mode !== 'selected') {
    return true;
  }
  return (
    sameSet(normalizedModelIds(first.modelAllowList), normalizedModelIds(second.modelAllowList)) &&
    sameSet(
      new Set(normalizeInferenceProviderIds(first.providerAllowList)),
      new Set(normalizeInferenceProviderIds(second.providerAllowList))
    )
  );
}

/** The group's saved model access policy as the form's draft, or defaults. */
export function savedOrgGroupModelAccess(
  group: Pick<OrgGroup, 'policies'> | undefined
): OrgGroupModelAccessDraft {
  const policy = group?.policies[0];
  if (policy === undefined) {
    return { ...DEFAULT_MODEL_ACCESS };
  }
  if (policy.data.mode === 'selected') {
    return canonicalOrgGroupModelAccessDraft({
      mode: 'selected',
      modelAllowList: policy.data.model_allow_list,
      providerAllowList: policy.data.provider_allow_list,
    });
  }
  return canonicalOrgGroupModelAccessDraft({
    mode: policy.data.mode,
    modelAllowList: [],
    providerAllowList: [],
  });
}

function modelAccessPolicyPayload(
  draft: OrgGroupModelAccessDraft,
  mode: Exclude<OrgGroupModelAccessMode, 'default'>
): OrgGroupModelAccessPolicy {
  if (mode === 'selected') {
    return {
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: [...draft.modelAllowList],
        provider_allow_list: [...draft.providerAllowList],
      },
    };
  }
  return { type: 'model_access', data: { mode } };
}

/** The policies a create request sends: none for defaults, else one policy. */
export function orgGroupModelAccessPoliciesForCreate(
  draft: OrgGroupModelAccessDraft
): readonly OrgGroupModelAccessPolicy[] {
  const canonical = canonicalOrgGroupModelAccessDraft(draft);
  const mode = canonical.mode;
  if (mode === 'default') {
    return [];
  }
  return [modelAccessPolicyPayload(canonical, mode)];
}

/** The updateDetails modelPolicy value, or undefined when the policy is unchanged. */
export function orgGroupModelAccessUpdate(
  initial: OrgGroupModelAccessDraft,
  next: OrgGroupModelAccessDraft
): OrgGroupModelAccessPolicy | null | undefined {
  if (sameModelAccess(initial, next)) {
    return undefined;
  }
  const after = canonicalOrgGroupModelAccessDraft(next);
  const mode = after.mode;
  if (mode === 'default') {
    return null;
  }
  return modelAccessPolicyPayload(after, mode);
}

/** How the model access sheet's catalog query resolves to one of its four states. */
type GroupModelAccessSheetState = 'loading' | 'error' | 'empty' | 'happy';

export function selectGroupModelAccessSheetState(
  query: Readonly<{ isPending: boolean; isError: boolean; hasData: boolean }>,
  rowCount: number
): GroupModelAccessSheetState {
  if (query.isPending) {
    return 'loading';
  }
  if (query.isError && !query.hasData) {
    return 'error';
  }
  return rowCount === 0 ? 'empty' : 'happy';
}

/** A group form's durable draft: its texts, member selection, search and model access. */
export type OrgGroupFormDraft = {
  name: string;
  description: string;
  memberIds: readonly string[];
  memberQuery: string;
  /** Absent in drafts written before model access was part of the form. */
  modelAccess?: OrgGroupModelAccessDraft;
};

const orgGroupModelAccessDraftSchema = z.strictObject({
  mode: z.enum(['default', 'all', 'none', 'selected']),
  modelAllowList: z.array(z.string()),
  providerAllowList: z.array(z.string()),
});

/**
 * The draft's stored shape. Strict on purpose: a value that carries any other
 * key was written by a build with a different form, so the caller reads it as no
 * draft and leaves it stored rather than coercing a shape it does not know.
 */
const orgGroupFormDraftSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  memberIds: z.array(z.string()),
  memberQuery: z.string(),
  modelAccess: orgGroupModelAccessDraftSchema.optional(),
});

/** Shape guard for a stored group form draft; another build's value is refused. */
export function isOrgGroupFormDraft(value: unknown): value is OrgGroupFormDraft {
  return orgGroupFormDraftSchema.safeParse(value).success;
}

export type OrgGroupNameError = OrganizationGroupNameError;

/**
 * The name verdict the form shows, matching `OrganizationGroupNameSchema` on the
 * server: a value made only of zero-width or control characters is as empty as
 * spaces, so it is `required` and the form keeps the existing copy for it.
 */
export function orgGroupNameError(name: string): OrgGroupNameError {
  return getOrganizationGroupNameError(name);
}

/**
 * The member ids after one row's switch moves, kept in the order the person
 * selected them: the payload is a set, but a stable order keeps the saved list
 * from reshuffling.
 */
export function toggleOrgGroupMember(
  memberIds: readonly string[],
  memberId: string,
  selected: boolean
): readonly string[] {
  if (selected) {
    return memberIds.includes(memberId) ? memberIds : [...memberIds, memberId];
  }
  return memberIds.filter(id => id !== memberId);
}

/**
 * Select or clear every member in the current search result, leaving a
 * selection the filter hides untouched — the web panel's rule.
 */
export function toggleOrgGroupMembers(
  memberIds: readonly string[],
  visibleMemberIds: readonly string[],
  selected: boolean
): readonly string[] {
  if (!selected) {
    const visible = new Set(visibleMemberIds);
    return memberIds.filter(id => !visible.has(id));
  }
  const selectedIds = new Set(memberIds);
  const added = visibleMemberIds.filter(id => !selectedIds.has(id));
  return added.length === 0 ? memberIds : [...memberIds, ...added];
}

/** The selection after a group's stored membership loads, in one order. */
export function sortOrgGroupMemberIds(memberIds: readonly string[]): readonly string[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...memberIds].sort();
}

/**
 * What the member picker shows. The list query's phases are exclusive: a pending
 * fetch has nothing to filter yet and a failed one has nothing to offer, so
 * neither may read as "no active member matches your search".
 */
export type OrgGroupMemberPickerState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'empty' }
  | { kind: 'list' };

export function selectOrgGroupMemberPickerState(
  query: Readonly<{ isPending: boolean; isError: boolean; hasData: boolean }>,
  visibleMemberCount: number
): OrgGroupMemberPickerState {
  if (query.isPending) {
    return { kind: 'loading' };
  }
  if (query.isError && !query.hasData) {
    return { kind: 'error' };
  }
  return visibleMemberCount === 0 ? { kind: 'empty' } : { kind: 'list' };
}

type OrgGroupFormValues = Readonly<{
  name: string;
  description: string;
  memberIds: readonly string[];
  modelAccess?: OrgGroupModelAccessDraft;
}>;

/** Whether a group form holds a change against the group it opened with. */
export function isOrgGroupFormDirty(
  values: OrgGroupFormValues,
  initial: OrgGroupFormValues | null
): boolean {
  if (initial === null) {
    const modelAccess =
      values.modelAccess === undefined
        ? DEFAULT_MODEL_ACCESS
        : canonicalOrgGroupModelAccessDraft(values.modelAccess);
    return (
      values.name.trim().length > 0 ||
      values.description.trim().length > 0 ||
      values.memberIds.length > 0 ||
      modelAccess.mode !== 'default'
    );
  }
  if (
    values.name !== initial.name ||
    values.description !== initial.description ||
    values.memberIds.length !== initial.memberIds.length ||
    !sameModelAccess(
      values.modelAccess ?? DEFAULT_MODEL_ACCESS,
      initial.modelAccess ?? DEFAULT_MODEL_ACCESS
    )
  ) {
    return true;
  }
  const initialMemberIds = new Set(initial.memberIds);
  return values.memberIds.some(id => !initialMemberIds.has(id));
}

/** How a group form leaves to the Groups list. */
export type OrgGroupFormExit =
  | {
      kind: 'list';
      /** The key of the list route the pop-to truncates to. */
      listRouteKey: string;
    }
  | { kind: 'back' }
  | { kind: 'push-list' };

/**
 * The way out of a saved group's form.
 *
 * The reader reaches this form from the Groups list, so returning to it truncates
 * the stack with one pop-to commit over the list that is already beneath. That
 * truncation also cuts a form the reader can never see again: the create form
 * this screen replaced on the first save stays in the stack when the retire that
 * `stack-safe-replace` schedules is dropped (its transition end is lost inside
 * the hook's short bound), and a plain pop would then land on that stale create
 * form, prefilled with the saved group's name — one Save away from a duplicate.
 *
 * Pop-to with no matching route rewrites the stack in one commit — the
 * remove-and-insert shape that crashes the Android native stack
 * (`stack-safe-replace.ts`) — so when no list is beneath, the form goes back to
 * the route that opened it. A form with nothing beneath it — restored or linked
 * as the only route of its stack — has neither a pop to make nor a list to
 * reuse: it replaces itself with the list through the stack-safe replace.
 */
export function orgGroupFormExit({
  routes,
  currentIndex,
  listRouteName,
}: Readonly<{
  /** The routes of the Stack this form is mounted in, bottom first. */
  routes: readonly { readonly name: string; readonly key: string }[];
  /** The index of this form in `routes`. */
  currentIndex: number;
  /** The route name the Groups list registers in this Stack. */
  listRouteName: string;
}>): OrgGroupFormExit {
  // The nearest list beneath: the pop-to truncates the stack to it, so its key
  // is the scene the leave reveals.
  let listIndex = -1;
  for (let index = Math.min(Math.max(currentIndex, 0), routes.length) - 1; index >= 0; index -= 1) {
    if (routes[index]?.name === listRouteName) {
      listIndex = index;
      break;
    }
  }
  if (listIndex !== -1) {
    const route = routes[listIndex];
    if (route !== undefined) {
      return { kind: 'list', listRouteKey: route.key };
    }
  }
  return currentIndex <= 0 ? { kind: 'push-list' } : { kind: 'back' };
}
