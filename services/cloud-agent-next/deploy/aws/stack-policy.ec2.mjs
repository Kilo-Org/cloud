// Canonical protected resources for template.ec2.json. CloudFormation requires the stack policy
// to be a standalone document, so stack-policy.ec2.json is the checked-in rendering of this list.
export const PROTECTED_STACK_RESOURCE_IDS = [
  'Artifacts',
  'EgressAddress',
  'PrivateSubnet',
  'ProxyAddressReservation',
  'PublicSubnet',
  'StackKey',
  'Vpc',
];

export function renderStackPolicy() {
  return {
    Statement: [
      {
        Effect: 'Allow',
        Principal: '*',
        Action: 'Update:*',
        Resource: '*',
      },
      {
        Effect: 'Deny',
        Principal: '*',
        Action: ['Update:Replace', 'Update:Delete'],
        Resource: PROTECTED_STACK_RESOURCE_IDS.map(id => `LogicalResourceId/${id}`),
      },
    ],
  };
}
