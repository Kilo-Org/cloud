import type { Env } from '../types.js';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { ByocSource } from '../byoc/owner.js';
import type {
  ScopedScmGrant,
  ScopedScmAdmissionDependencies,
} from '../scm-broker/scoped-admission.js';
import {
  createAwsEgressIdentity,
  type AwsScopedEgressContext,
  type AwsEgressProof,
} from './aws-egress-identity.js';
import { recordAwsEgressAudit } from './aws-egress-audit.js';
import { admitAwsScm, type AwsScmAdmission } from './aws-scm-admission.js';
export type { AwsEgressProof, AwsScopedEgressContext } from './aws-egress-identity.js';

export function createAwsScopedEgressAdmission<
  G extends ScopedScmGrant,
  C extends AwsScopedEgressContext<G>,
>(deps: {
  env: Env;
  serial: ScopedScmAdmissionDependencies<G, C>['serial'];
  readContext: () => Promise<C>;
  resolve: ScopedScmAdmissionDependencies<G, C>['resolve'];
  persist: ScopedScmAdmissionDependencies<G, C>['persist'];
  revalidate?: ScopedScmAdmissionDependencies<G, C>['revalidate'];
  memberIds: (grant: G) => readonly string[];
  resolveEc2Configuration?: (source: ByocSource) => Promise<AwsEc2ByocConfiguration>;
  now?: () => number;
}) {
  const identity = createAwsEgressIdentity<G, C>(deps);
  return {
    identity,
    audit: (proof: AwsEgressProof, value: unknown) =>
      recordAwsEgressAudit({ env: deps.env, identity }, proof, value),
    admitScm: (proof: AwsEgressProof, request: AwsScmAdmission) =>
      admitAwsScm({ ...deps, identity }, proof, request),
  };
}
