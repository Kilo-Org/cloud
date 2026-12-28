import { sql } from 'drizzle-orm';
import type { authMethod } from '../db/tables';

type AuthMethod = (typeof authMethod.enumValues)[number];

/** Auth methods that prove control of an email address, in canonical SQL order. */
export const EMAIL_AMR_METHODS: readonly AuthMethod[] = ['email_link', 'email_code'];

const emailAmrList = EMAIL_AMR_METHODS.map(method => `'${method}'`).join(', ');
export const emailAmr = sql.raw(`ARRAY[${emailAmrList}]::uts.auth_method[]`);

const emailAmrMethods = new Set<string>(EMAIL_AMR_METHODS);
export const hasEmailAmr = (amr: readonly string[]) =>
  amr.some(method => emailAmrMethods.has(method));
