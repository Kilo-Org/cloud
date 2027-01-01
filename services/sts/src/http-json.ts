import { readBoundedBody } from '@kilocode/worker-utils';

export type BoundedJsonRead =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'missing_body' | 'read_failed' | 'invalid_json' };

export async function readBoundedJson(response: Response, limit: number): Promise<BoundedJsonRead> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: 'too_large' };
  }
  if (response.body === null) return { ok: false, reason: 'missing_body' };
  const r = await readBoundedBody(response.body, limit);
  if (!r.ok) return { ok: false, reason: r.reason === 'too_large' ? 'too_large' : 'read_failed' };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(r.bytes)) };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}
