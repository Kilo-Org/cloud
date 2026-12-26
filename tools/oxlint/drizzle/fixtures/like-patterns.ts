import { ilike, like } from 'drizzle-orm';
import { CONSTANT_PATTERN } from './constants';

declare const emailColumn: Parameters<typeof ilike>[0];
declare const nameColumn: Parameters<typeof like>[0];
const CONSTANT_ARRAY = ['alpha', 'beta'];

function escapeLikePattern(value: string): string {
  return value.replace(/[%_\\]/g, '\\$&');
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
  ilike(emailColumn, `%${input.replace(/[%_]/g, '\\$&')}%`); // reported
  ilike(emailColumn, `%${input.replace(/[%_\\]/g, match => match + '\\')}%`); // reported
  if (!input.includes('%') && !input.includes('_') && !input.includes('\\')) {
    ilike(emailColumn, `%${input}%`); // reported
  }
}
