/** D1 stores '' for the null/default variant; application code uses null. */
export function variantToStorage(variant: string | null | undefined): string {
  return variant ?? '';
}

/** Convert a D1-stored variant ('' = null) back to the application null form. */
export function variantFromStorage(stored: string | null | undefined): string | null {
  if (stored == null || stored === '') return null;
  return stored;
}
