const CONTROL_CHAR = /\p{Cc}/u;

/** Whether a value contains a Unicode Cc control character. */
export function hasControlChars(value: string): boolean {
  return CONTROL_CHAR.test(value);
}

/** A value as one word in a POSIX shell command line. */
export function quoteShellArg(value: string): string {
  if (hasControlChars(value)) {
    throw new RangeError('shell arguments cannot contain control characters');
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
