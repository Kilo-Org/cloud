/** One poll tick's fetch; `null` means the fetch failed. */
export async function fetchTrayRowsOrNull<Row>(
  fetchRows: (organizationId: string | null) => Promise<readonly Row[]>,
  organizationId: string | null
): Promise<readonly Row[] | null> {
  try {
    const rows = await fetchRows(organizationId);
    return rows;
  } catch {
    return null;
  }
}

/** Wait between refresh polls. */
export async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}
