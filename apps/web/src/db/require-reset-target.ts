/**
 * Applies the reset-target decision before the shared drizzle module chooses its connection.
 *
 * Must be imported after `./load-env` and before anything that imports
 * `@kilocode/web-shared/lib/drizzle`, because module evaluation follows import order and drizzle
 * reads `IS_SCRIPT` and the connection URL once, at load.
 */
import { selectedPostgresUrlVariable } from '@kilocode/db';
import { refusalMessage, resolveResetTarget } from './reset-target';

const appUrlVariable = selectedPostgresUrlVariable();
const target = resolveResetTarget(process.env[appUrlVariable], process.env.POSTGRES_SCRIPT_URL);

if (target.kind === 'refuse') {
  console.error(refusalMessage(target, appUrlVariable));
  process.exit(1);
}

process.env.POSTGRES_SCRIPT_URL = target.scriptUrl;
