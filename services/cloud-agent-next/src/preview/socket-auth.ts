import {
  PreviewParentSessionSchema,
  UTS_PREVIEW_PARENT_ISSUED_AT_HEADER,
  UTS_PREVIEW_PARENT_SID_HEADER,
} from '@kilocode/uts-contracts';
import type { UtsSocketRecord } from '../uts-socket-revocation.js';

const PARENT_SUB_HEADER = 'x-kilo-preview-parent-sub';

export function setPreviewParentMarkers(headers: Headers, record: UtsSocketRecord): void {
  headers.set(PARENT_SUB_HEADER, record.sub);
  headers.set(UTS_PREVIEW_PARENT_SID_HEADER, record.sid);
  headers.set(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER, String(record.issuedAt));
}

export function readPreviewParentMarkers(headers: Headers): UtsSocketRecord | null {
  const sub = headers.get(PARENT_SUB_HEADER);
  if (sub === null) return null;
  return (
    PreviewParentSessionSchema.safeParse({
      sub,
      sid: headers.get(UTS_PREVIEW_PARENT_SID_HEADER),
      issuedAt: Number(headers.get(UTS_PREVIEW_PARENT_ISSUED_AT_HEADER)),
    }).data ?? null
  );
}
