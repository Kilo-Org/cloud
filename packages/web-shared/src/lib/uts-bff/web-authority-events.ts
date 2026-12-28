import {
  SubjectOperationRequestSchema,
  UTS_AUTHORITY_KINDS,
  UTS_AUTHORITY_REQUEST_SCHEMAS,
  UTS_SUBJECT_OPERATION_KINDS,
  UTS_SUBJECT_OPERATIONS,
  type AuthorityKind,
  type SubjectOperation,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { webAccountCopyEnabled } from './account-import-config';

export class WebAuthorityHoldUnavailable extends Error {
  constructor(message = 'Could not confirm the authority change. Try again shortly.') {
    super(message);
    this.name = 'WebAuthorityHoldUnavailable';
  }
}

const common = { operation_id: true, subject: true, source_version: true } as const;

/**
 * Body of one subject-operation event: the operation contract without its envelope, with the
 * reason narrowed to the operation's canonical reason list.
 */
type SubjectOperationBody<K extends SubjectOperation> = Omit<
  z.input<typeof SubjectOperationRequestSchema>,
  'operation_id' | 'subject' | 'source_version' | 'reason'
> & {
  reason: (typeof UTS_SUBJECT_OPERATIONS)[K]['reasons'][number];
};

/** Body of one authority sync event: its contract without the shared envelope fields. */
type AuthorityBody<K extends AuthorityKind> = Omit<
  z.input<(typeof UTS_AUTHORITY_REQUEST_SCHEMAS)[K]>,
  'operation_id' | 'subject' | 'source_version'
>;

type WebAuthorityPayloads = {
  [K in SubjectOperation]: z.ZodType<SubjectOperationBody<K>>;
} & {
  [K in AuthorityKind]: z.ZodType<AuthorityBody<K>>;
};

/**
 * Strips the shared envelope from an authority request schema. The contract map constrains every
 * entry to a `z.ZodObject`, so a non-omittable schema fails at the contract map instead of here.
 */
function authorityPayloadSchema(schema: z.ZodObject): z.ZodType {
  return schema.omit(common);
}

const webAuthorityPayloads = {
  ...Object.fromEntries(
    UTS_SUBJECT_OPERATION_KINDS.map(
      operation =>
        [
          operation,
          SubjectOperationRequestSchema.omit(common).extend({
            reason: z.enum(UTS_SUBJECT_OPERATIONS[operation].reasons),
          }),
        ] as const
    )
  ),
  ...Object.fromEntries(
    UTS_AUTHORITY_KINDS.map(
      kind => [kind, authorityPayloadSchema(UTS_AUTHORITY_REQUEST_SCHEMAS[kind])] as const
    )
  ),
} as WebAuthorityPayloads;

export { webAuthorityPayloads };

export type WebAuthorityEvent =
  | {
      [K in SubjectOperation]: { kind: K; body: SubjectOperationBody<K> };
    }[SubjectOperation]
  | {
      [K in AuthorityKind]: { kind: K; body: AuthorityBody<K> };
    }[AuthorityKind];

export function webAuthorityEnabled(): boolean {
  return webAccountCopyEnabled();
}

export function webAuthorityHoldEnabled(): boolean {
  return webAuthorityEnabled() && process.env.UTS_WEB_AUTHORITY_HOLD === 'on';
}

/**
 * Whether outbox writes require `withWebAuthorityWriter` transaction validation (enforcing
 * `UnfencedWebAuthorityWriterError` on unmarked direct writes and epoch invalidation on commit).
 */
export function fencedWebAuthorityWriters(): boolean {
  return webAuthorityHoldEnabled();
}

export function isSubjectOperation(kind: string): kind is SubjectOperation {
  return Object.hasOwn(UTS_SUBJECT_OPERATIONS, kind);
}

/**
 * The snapshot version before a version row exists: the authority version when one does, else
 * the user row's update time. Never seeds a version; an unrelated profile edit can move the
 * fallback input, and historical accounts keep this acceptance.
 */
export function authorityVersionOrUserUpdatedAt(
  authorityVersion: number | null | undefined,
  userUpdatedAt: string
): number {
  return authorityVersion ?? Date.parse(userUpdatedAt);
}

export function invalidatesWebAccountCopy(
  event: WebAuthorityEvent & { invalidates?: boolean }
): boolean {
  if (event.invalidates) return true;
  switch (event.kind) {
    case 'revoke':
    case 'end-browser-sessions':
    case 'end-device-sessions':
    case 'revoke-api-credentials':
    case 'credential-removal':
    case 'credential-reset':
    case 'workos-relink':
      return true;
    case 'email':
      return event.body.move?.kind === 'unconfirmed';
    default:
      return false;
  }
}
