import {
  PreviewParentSessionSchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
} from '@kilocode/uts-contracts';
import { PREVIEW_MARKER_PREFIX } from '../shared/preview-headers.js';
import type { UtsSocketRecord } from '../uts-socket-revocation.js';

const PARENT_SUB_HEADER = `${PREVIEW_MARKER_PREFIX}parent-sub`;
const PARENT_KID_HEADER = `${PREVIEW_MARKER_PREFIX}parent-kid`;
const PARENT_ORG_HEADER = `${PREVIEW_MARKER_PREFIX}parent-org`;

export function setPreviewParentMarkers(headers: Headers, record: UtsSocketRecord): void {
  headers.set(PARENT_SUB_HEADER, record.sub);
  headers.set(UTS_PREVIEW_PARENT_SID_HEADER, record.sid);
  headers.set(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER, String(record.issuedAt));
  if (record.kid === undefined) headers.delete(PARENT_KID_HEADER);
  else headers.set(PARENT_KID_HEADER, record.kid);
  if (record.org === undefined) headers.delete(PARENT_ORG_HEADER);
  else headers.set(PARENT_ORG_HEADER, record.org);
}

export function readPreviewParentMarkers(headers: Headers): UtsSocketRecord | null {
  const sub = headers.get(PARENT_SUB_HEADER);
  if (sub === null) return null;
  const parsed = PreviewParentSessionSchema.safeParse({
    sub,
    sid: headers.get(UTS_PREVIEW_PARENT_SID_HEADER),
    issuedAt: Number(headers.get(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER)),
    org: headers.get(PARENT_ORG_HEADER) || undefined,
  });
  if (!parsed.success) return null;
  const kid = headers.get(PARENT_KID_HEADER);
  return kid === null || kid.length === 0 ? parsed.data : { ...parsed.data, kid };
}
