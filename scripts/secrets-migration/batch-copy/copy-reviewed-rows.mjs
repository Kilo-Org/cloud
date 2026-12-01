async function stillActive(isActive) {
  try {
    return (await isActive()) === true;
  } catch {
    return false;
  }
}

/**
 * Supply a createManifest result and the exact scope from trusted producer admission.
 * isActive() must check both the enable signal and the deadline on every call.
 * readApprovedSource(name) reads only that binding in the admitted scope.
 * createAtApprovedDestination({ destination, environment, value }) must Create only, without
 * retrying. Return 'created' only on confirmed Create, or 'conflict' on a confirmed collision.
 *
 * Only 'copied' carries a names-only receipt. Validate names against independently observed
 * scope before accepting them. Failure does not undo prior writes; reconcile them before any
 * further run. A receipt does not prove source provenance or equality.
 */
export async function copyReviewedRows({
  manifest,
  scope,
  readApprovedSource,
  createAtApprovedDestination,
  isActive,
}) {
  if (
    typeof readApprovedSource !== 'function' ||
    typeof createAtApprovedDestination !== 'function' ||
    typeof isActive !== 'function'
  ) {
    return { outcome: 'invalid_adapter' };
  }

  let entries;
  try {
    entries = manifest.entriesFor(scope);
    if (entries.length === 0) return { outcome: 'scope_mismatch' };
  } catch {
    return { outcome: 'scope_mismatch' };
  }

  const names = [];
  for (const { source, destination, environment } of entries) {
    if (!(await stillActive(isActive))) return { outcome: 'inactive' };

    let value;
    try {
      value = await readApprovedSource(source);
    } catch {
      return { outcome: 'read_failed' };
    }
    if (typeof value !== 'string' || value.length === 0) return { outcome: 'missing_source' };

    if (!(await stillActive(isActive))) return { outcome: 'inactive' };

    let outcome;
    try {
      outcome = await createAtApprovedDestination({ destination, environment, value });
    } catch {
      return { outcome: 'write_unconfirmed' };
    }
    if (outcome === 'conflict') return { outcome: 'conflict' };
    if (outcome !== 'created') return { outcome: 'write_unconfirmed' };
    names.push(source);
  }
  return { outcome: 'copied', names };
}
