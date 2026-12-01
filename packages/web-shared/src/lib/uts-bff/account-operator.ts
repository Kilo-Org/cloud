import 'server-only';
import { createUtsAccountOperator } from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';

export const utsAccountOperator = createUtsAccountOperator({
  mint: request => stsServiceToken('production', request),
});
