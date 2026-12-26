import { ilike, like } from 'drizzle-orm';

declare const CONSTANT_PATTERN: string;

declare const emailColumn: Parameters<typeof ilike>[0];
declare const nameColumn: Parameters<typeof like>[0];
const CONSTANT_ARRAY = ['alpha', 'beta'];

function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
}

const pattern = escapeLikePattern('safe');

export function shadowedPatterns(input: string) {
  const handler = ({ pattern }: { pattern: string }) => like(nameColumn, pattern); // reported
  const withDefault = (pattern: string = input) => like(nameColumn, pattern); // reported
  const withRest = (...[pattern]: string[]) => like(nameColumn, pattern); // reported
  const { pattern: renamed } = { pattern: input };
  like(nameColumn, renamed); // reported
  try {
    throw new Error('x');
  } catch ({ pattern }: any) {
    like(nameColumn, pattern); // reported
  }
  handler({ pattern: input });
  withDefault(input);
  withRest(input);
}

export function safePatterns(input: string) {
  ilike(emailColumn, '%fixed%');
  ilike(emailColumn, `${CONSTANT_PATTERN}%`);
  ilike(emailColumn, `%${escapeLikePattern(input)}%`);
  ilike(emailColumn, `%${input.replace(/[%_\\]/g, '\\$&')}%`);
  ilike(emailColumn, `%${input.replace(/[%_\\]/g, match => '\\' + match)}%`);
  const escaped = escapeLikePattern(input);
  const escapedPattern = `%${escaped}%`;
  ilike(emailColumn, escapedPattern);
  ilike(emailColumn, input ? `%${escapeLikePattern(input)}%` : '%');
  CONSTANT_ARRAY.map(entry => like(nameColumn, `%${entry}%`));
}

export function unsafePatterns(input: string) {
  ilike(emailColumn, `%${input}%`); // reported
  like(nameColumn, input); // reported
  const pattern = `%${input}%`;
  ilike(emailColumn, pattern); // reported
  ilike(emailColumn, `%${input.replace(/[^%_\\]/g, '\\$&')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_\\]/g, '\\$0')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_\\]/, '\\$&')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_\\]/gy, '\\$&')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_]/g, '\\$&')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_\\]/g, match => match + '\\')}%`); // reported
  if (!input.includes('%') && !input.includes('_') && !input.includes('\\')) {
    ilike(emailColumn, `%${input}%`); // reported
  }
}
