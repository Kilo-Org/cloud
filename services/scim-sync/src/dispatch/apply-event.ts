import type { DirectoryGroup, DirectoryUser, Event } from '@workos-inc/node';

import {
  callApp,
  CREDENTIAL_UNAVAILABLE_CODE,
  type AppCallContext,
  type AttemptOutcome,
} from './app-client';
import {
  type DSYNC_EVENT_TAXONOMY,
  directoryIdOf,
  dsyncDispatchKindOf,
  type DsyncDispatchKind,
  type DsyncEventName,
} from '../dsync-events';
import {
  DirectoryMembershipRemovalResultSchema,
  DirectoryMembershipResultSchema,
  DirectoryMembershipRevokeAllResultSchema,
  DirectoryMembershipSchema,
  DirectoryOrganizationUpsertSchema,
  DirectorySubOrganizationUpsertSchema,
  DirectorySyncDeleteResultSchema,
  DirectorySyncUpsertResultSchema,
  DirectoryUserRevokeAllSchema,
  DirectoryUserUpsertSchema,
  WorkOSIdSchema,
  type DirectoryMembership,
  type DirectoryOrganizationUpsert,
  type DirectorySubOrganizationUpsert,
  type DirectoryUserRevokeAll,
  type DirectoryUserUpsert,
} from '@kilocode/scim-contracts';

export { directoryIdOf };

/**
 * Maps one WorkOS directory event onto the app's internal endpoints and
 * applies it.
 *
 * An event stops at the first call that is not `applied`. A membership add
 * issues its group and user upserts concurrently, because they touch
 * independent rows and are idempotent, then adds the membership only once both
 * applied: a conflicted prerequisite leaves nothing to add the user to. The
 * caller commits the cursor only when every call applied, so a partial event
 * replays in full — which is safe, because every route is an idempotent upsert
 * keyed on a WorkOS identifier.
 *
 * Total, like `callApp`: an unexpected throw becomes an outcome for *this*
 * event rather than unwinding into the poll's catch, where it would be
 * recorded as a poll-level error with no event id, no `event_failures` row and
 * an unmoved cursor — so every later poll would refetch the same event and
 * throw again, forever, with nothing in the held-failure view naming it.
 */
export async function applyEvent(ctx: AppCallContext, event: Event): Promise<AttemptOutcome> {
  try {
    return await dispatch(ctx, event);
  } catch (error) {
    // `conflict`, deliberately, and neither of the obvious alternatives.
    //
    // Not `unavailable`: an exception here is this Worker failing to build a
    // request, which says nothing about whether the app can answer, and
    // `conflict` also bounds the directory's aggregate conflict window rather
    // than retrying every malformed event of that directory across the full
    // unavailable attempt cap.
    //
    // Not `terminal` either: a throw is not proof the event is unapplicable.
    // The SDK passes optional fields through without defaulting them, so the
    // same shape may be a missing field this dispatcher should tolerate, a
    // transient failure, or a real bug — and the loop cannot tell which.
    //
    // `conflict` is the only class that both retries and ends: the budget from
    // the first failure gives a transient cause room to clear, and once it is
    // spent the event is parked with its id, so the loop makes progress
    // instead of spinning on one event.
    //
    // The message, not the payload: this dispatcher reads fields off `data`
    // rather than echoing them, so a throw from it carries structural text —
    // and an event's `data` is never logged.
    return {
      class: 'conflict',
      status: null,
      code: null,
      reason: `${event.event} could not be dispatched: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

type EventNamesForKind<K extends DsyncDispatchKind> = {
  [N in DsyncEventName]: (typeof DSYNC_EVENT_TAXONOMY)[N]['kind'] extends K ? N : never;
}[DsyncEventName];

type DsyncEventFor<K extends DsyncDispatchKind> = Extract<Event, { event: EventNamesForKind<K> }>;

type DispatchHandlers = {
  [K in DsyncDispatchKind]: (
    ctx: AppCallContext,
    event: DsyncEventFor<K>
  ) => AttemptOutcome | Promise<AttemptOutcome>;
};

const handlers: DispatchHandlers = {
  activateDirectory: (ctx, event) => {
    // Without an organization there is nothing to bind the directory to, and
    // no request body can express its absence. Terminal without a call: the
    // field is assigned when the directory is created, so it does not
    // appear later.
    const { organizationId } = event.data;
    if (organizationId === undefined || organizationId === '') {
      return terminalPayload(
        'dsync.activated carries no organizationId, so no organization can be bound'
      );
    }

    const invalidId = invalidPathId('directoryId', event.data.id);
    if (invalidId !== null) return invalidId;

    const body: DirectoryOrganizationUpsert = {
      workOSOrganizationId: organizationId,
      name: event.data.name,
      // Absent and empty both mean this directory has captured no domains, so
      // an activation for a directory with none maps to the organization
      // upsert and applies. An empty list says nothing about domains to the
      // route, which therefore clears nothing.
      capturedDomains: (event.data.domains ?? []).map(d => d.domain),
    };
    return callApp(ctx, {
      method: 'PUT',
      path: `/api/internal/scim/organizations/${encodeURIComponent(event.data.id)}`,
      body,
      requestSchema: DirectoryOrganizationUpsertSchema,
      responseSchema: DirectorySyncUpsertResultSchema,
    });
  },

  deleteDirectory: (ctx, event) => {
    const invalidId = invalidPathId('directoryId', event.data.id);
    if (invalidId !== null) return invalidId;

    return callApp(ctx, {
      method: 'DELETE',
      path: `/api/internal/scim/organizations/${encodeURIComponent(event.data.id)}`,
      responseSchema: DirectorySyncDeleteResultSchema,
    });
  },

  upsertGroup: (ctx, event) => upsertGroup(ctx, event.data),

  deleteGroup: (ctx, event) => {
    const invalidId = invalidPathId('groupId', event.data.id);
    if (invalidId !== null) return invalidId;

    return callApp(ctx, {
      method: 'DELETE',
      path: `/api/internal/scim/sub-organizations/${encodeURIComponent(event.data.id)}`,
      responseSchema: DirectorySyncDeleteResultSchema,
    });
  },

  // A non-active state is the identity provider withholding or deprovisioning
  // the person without removing them, so it revokes access rather than
  // provisioning an account or applying attributes.
  upsertUser: (ctx, event) =>
    event.data.state !== 'active'
      ? revokeAllMemberships(ctx, event.data)
      : upsertUser(ctx, event.data),

  // Memberships only, never the account: `softDeleteUser` anonymizes an account
  // and refuses outright when a live subscription exists, so a directory
  // departure is not an account deletion.
  revokeUser: (ctx, event) => revokeAllMemberships(ctx, event.data),

  addMembership: async (ctx, event) => {
    // An inactive user is not provisioned or added to the group; revoke any
    // existing memberships instead so removal tombstones are preserved.
    if (event.data.user.state !== 'active') {
      return revokeAllMemberships(ctx, event.data.user);
    }

    // The payload carries the whole group and the whole user, which is every
    // field their upserts need, so both run first and the event no longer
    // depends on its `group.created` and `user.created` having been seen.
    // Both are no-ops in the normal case. They touch independent rows and are
    // idempotent, so issue them concurrently; the membership add still waits
    // until both prerequisites have applied.
    const [group, user] = await Promise.all([
      upsertGroup(ctx, event.data.group),
      upsertUser(ctx, event.data.user),
    ]);
    // A credential outage is an operator problem, not a property of either
    // prerequisite: return it ahead of any sibling conflict or transient
    // failure so a concurrent secret read is never masked.
    const credentialFailure = [group, user].find(
      outcome => outcome.class === 'unavailable' && outcome.code === CREDENTIAL_UNAVAILABLE_CODE
    );
    if (credentialFailure !== undefined) return credentialFailure;
    if (group.class !== 'applied') return group;
    if (user.class !== 'applied') return user;

    const body: DirectoryMembership = {
      directoryGroupId: event.data.group.id,
      externalId: event.data.user.id,
    };
    return callApp(ctx, {
      method: 'PUT',
      path: '/api/internal/scim/memberships',
      body,
      requestSchema: DirectoryMembershipSchema,
      responseSchema: DirectoryMembershipResultSchema,
    });
  },

  removeMembership: (ctx, event) => {
    // No prerequisite upserts. An unknown group or user means there is no
    // membership to revoke, which is what the event asserts, and the route
    // converges on that; provisioning them would create an account for a user
    // who is leaving the directory.
    const body: DirectoryMembership = {
      directoryGroupId: event.data.group.id,
      externalId: event.data.user.id,
    };
    return callApp(ctx, {
      method: 'DELETE',
      path: '/api/internal/scim/memberships',
      body,
      requestSchema: DirectoryMembershipSchema,
      responseSchema: DirectoryMembershipRemovalResultSchema,
    });
  },
};

async function dispatch(ctx: AppCallContext, event: Event): Promise<AttemptOutcome> {
  const kind = dsyncDispatchKindOf(event.event);
  if (kind === null) {
    // Unreachable through the Events API: `DSYNC_EVENTS` is an allowlist, so
    // nothing else is ever returned. Terminal rather than thrown, so that a
    // filter and a dispatcher that disagree after a deploy park one event
    // instead of stalling the whole stream.
    return terminalPayload(`unhandled event type ${event.event}`);
  }
  return dispatchWithHandler(ctx, kind, event as Event & { event: DsyncEventName });
}

async function dispatchWithHandler<K extends DsyncDispatchKind>(
  ctx: AppCallContext,
  kind: K,
  event: Event & { event: DsyncEventName }
): Promise<AttemptOutcome> {
  // The taxonomy maps each event name to the handler for its payload shape.
  return handlers[kind](ctx, event as DsyncEventFor<K>);
}

async function upsertGroup(ctx: AppCallContext, group: DirectoryGroup): Promise<AttemptOutcome> {
  const invalidId = invalidPathId('groupId', group.id);
  if (invalidId !== null) return invalidId;

  const body: DirectorySubOrganizationUpsert = {
    directoryId: group.directoryId,
    directoryIdpId: group.idpId,
    name: group.name,
  };
  return callApp(ctx, {
    method: 'PUT',
    path: `/api/internal/scim/sub-organizations/${encodeURIComponent(group.id)}`,
    body,
    requestSchema: DirectorySubOrganizationUpsertSchema,
    responseSchema: DirectorySyncUpsertResultSchema,
  });
}

async function upsertUser(ctx: AppCallContext, user: DirectoryUser): Promise<AttemptOutcome> {
  const invalidId = invalidPathId('userId', user.id);
  if (invalidId !== null) return invalidId;

  // The SDK types `email` nullable and the endpoint requires it, because a
  // Kilo account cannot exist without an address. A directory user without
  // one is terminal without a call: no request body can express it, and no
  // later event re-sends this one.
  if (user.email === null || user.email === '') {
    return terminalPayload('directory user carries no email, which the user upsert requires');
  }

  const body: DirectoryUserUpsert = {
    directoryId: user.directoryId,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
  };
  return callApp(ctx, {
    method: 'PUT',
    path: `/api/internal/scim/users/${encodeURIComponent(user.id)}`,
    body,
    requestSchema: DirectoryUserUpsertSchema,
    responseSchema: DirectorySyncUpsertResultSchema,
  });
}

/**
 * The directory user is in the path and its directory is in the body, which
 * scopes the revocation: an account that also belongs to another directory's
 * organization keeps those memberships. `DirectoryUser.directoryId` carries it
 * on every branch that reaches here: deletions, non-active users, and additions
 * of inactive directory users.
 */
async function revokeAllMemberships(
  ctx: AppCallContext,
  user: DirectoryUser
): Promise<AttemptOutcome> {
  const invalidId = invalidPathId('userId', user.id);
  if (invalidId !== null) return invalidId;

  const body: DirectoryUserRevokeAll = { directoryId: user.directoryId };
  return callApp(ctx, {
    method: 'DELETE',
    path: `/api/internal/scim/users/${encodeURIComponent(user.id)}/memberships`,
    body,
    requestSchema: DirectoryUserRevokeAllSchema,
    responseSchema: DirectoryMembershipRevokeAllResultSchema,
  });
}

function invalidPathId(field: string, value: string): AttemptOutcome | null {
  const parsed = WorkOSIdSchema.safeParse(value);
  if (parsed.success) return null;

  const codes = [...new Set(parsed.error.issues.map(issue => issue.code))].sort().join(', ');
  return terminalPayload(`invalid ${field}: ${codes}`);
}

/**
 * A payload this dispatcher cannot turn into a request at all. Terminal with
 * no HTTP call and no status, because there is nothing to ask the app.
 */
function terminalPayload(reason: string): AttemptOutcome {
  return { class: 'terminal', status: null, code: null, reason };
}
