declare const url: string;
declare const flag: boolean;
declare function risky(): Promise<void>;

export async function tryCatchConsumeFallsThrough() {
  const response = await fetch(url);
  try {
    await risky();
    await response.body?.cancel();
  } catch {
    await response.body?.cancel();
  }
  if (flag) return { ok: false };
  return response;
}
