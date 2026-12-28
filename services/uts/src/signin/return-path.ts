/**
 * Maximum length of a sign-in return_to path, enforced both at runtime and by the persisted
 * database check constraints. Kept in a zero-dependency leaf module so schema definitions and
 * drizzle-kit can share the constant without importing the sign-in runtime.
 */
export const SIGN_IN_RETURN_PATH_MAX_LENGTH = 4096;
