import { type GlanceableSessionRow } from '@kilocode/app-shared/glanceable-agents-snapshot';

/**
 * One session row as the front-approval picker reads it: the active-sessions
 * row the glanceable snapshot is built from, the session id the approve call
 * needs, and the connection id that marks a cloud-agent row. Structurally a
 * `GlanceableSessionRow`, so the picker and the snapshot counts can never
 * disagree about what `permission` means.
 */
export type FrontApprovableRow = GlanceableSessionRow & {
  id: string;
  connectionId?: string | null;
};

/**
 * The shared ranking owns which rows qualify and their order: only
 * `permission` rows qualify, a cloud-agent permission outranks an older
 * non-cloud permission, then the earliest parseable `statusUpdatedAt` wins with
 * missing or unparseable times last and list order breaking ties.
 */
export {
  pickFrontApprovableSession,
  rankApprovableSessions,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
