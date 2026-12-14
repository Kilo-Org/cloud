import { REMOVE_FROM_BODY_BLOCKED_SEGMENTS } from '@kilocode/db';

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return typeof value === 'object' && value !== null;
}

function deleteSegments(target: unknown, segments: readonly string[]): number {
  if (!isContainer(target)) return 0;
  const [segment, ...rest] = segments;
  if (segment === '*') {
    let removed = 0;
    for (const child of Object.values(target)) removed += deleteSegments(child, rest);
    return removed;
  }
  if (Array.isArray(target) || !Object.hasOwn(target, segment)) return 0;
  if (rest.length === 0) {
    delete target[segment];
    return 1;
  }
  return deleteSegments(target[segment], rest);
}

/**
 * Deletes the field a dotted path names, for example `usage`, `tools.*.function.strict` or
 * `messages.*.content.*.cache_control`. `*` stands for every element of an array or every value
 * of an object; a plain segment never reaches into array elements. Where an intermediate value is
 * missing or is not an object or array, nothing is deleted. Only own properties are visited. A path
 * with an empty segment, a path with a segment listed in `REMOVE_FROM_BODY_BLOCKED_SEGMENTS`, and a
 * path whose last segment is `*` delete nothing, and each one looks the same as a field that was
 * already absent.
 */
export function deleteAtPath(root: unknown, path: string) {
  const segments = path.split('.');
  if (
    segments.some(segment => segment === '' || REMOVE_FROM_BODY_BLOCKED_SEGMENTS.has(segment)) ||
    segments[segments.length - 1] === '*'
  ) {
    return 0;
  }
  return deleteSegments(root, segments);
}

export function removeConfiguredRequestFields(body: object, paths: readonly string[] | undefined) {
  if (!paths) return;
  let removedFields = 0;
  for (const path of paths) removedFields += deleteAtPath(body, path);
  if (removedFields > 0) {
    console.debug('[removeConfiguredRequestFields] applied remove_from_body', { removedFields });
  }
}
