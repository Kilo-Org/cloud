/**
 * Runs before `next build` (the `build` script): a Vercel production build
 * without `ADMIN_STEP_UP_ENABLED=true` fails here, and a preview build with a
 * value that is neither `true` nor `false` fails too. Local and CI builds have
 * no `VERCEL` and skip the check; see `checkAdminStepUpForDeployment`.
 */
import { checkAdminStepUpForDeployment } from '@kilocode/web-shared/lib/admin/step-up-policy';

const check = checkAdminStepUpForDeployment(process.env);

if (check.kind === 'refused') {
  process.stderr.write(`${check.message}\n`);
  process.exit(1);
}
if (check.kind === 'valid') {
  process.stdout.write('ADMIN_STEP_UP_ENABLED is valid for this deployment.\n');
}
