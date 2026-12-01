// Body-read error messages can include request content and must not be logged.
export function describeBodyReadError(error: unknown): { error_name: string } {
  return { error_name: error instanceof Error ? error.name : typeof error };
}
