/** Whether value is an integer port number in the range 1-65535. */
export function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** Parses trimmed port text, returning null for empty or out-of-range input. */
export function parsePort(text: string): number | null {
  const value = Number(text.trim());
  return isValidPort(value) ? value : null;
}
