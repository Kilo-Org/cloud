/** Whether `value` contains any Unicode control character. */
export function hasControlChars(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

/** A value as one word in a POSIX shell command line. */
export function quoteShellArg(value: string): string {
  if (hasControlChars(value)) {
    throw new RangeError('Shell arguments must not contain control characters');
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
