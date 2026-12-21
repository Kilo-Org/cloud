/**
 * Whether a hostname names the machine the code runs on.
 *
 * Re-exported from the single canonical implementation in `@kilocode/app-shared/utils` so web and
 * worker modules agree on the same set.
 */
export { isLoopbackHostname } from '@kilocode/app-shared/utils';
