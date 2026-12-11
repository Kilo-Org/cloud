import {
  BundleDO as StsBundleDO,
  RefresherDO as StsRefresherDO,
  SecretsBroker as StsSecretsBroker,
} from '../../src/index';
import { servedMintAuthority, servedPolicies } from './served-policies';

export { default } from '../../src/index';
export * from '../../src/index';

// The test Worker runs as `development`, where no shipped Worker policy is served.
export class BundleDO extends StsBundleDO {
  static override readonly policies = servedPolicies;
}
export class RefresherDO extends StsRefresherDO {
  static override readonly policies = servedPolicies;
}
export class SecretsBroker extends StsSecretsBroker {
  static override readonly mintAuthority = servedMintAuthority;
}
