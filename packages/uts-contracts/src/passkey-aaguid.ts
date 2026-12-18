/**
 * Offline passkey authenticator metadata by AAGUID (WebAuthn Level 3, section 6.5.1).
 *
 * The AAGUID an authenticator reports at registration names its model or passkey provider. It is
 * self-asserted under `none` attestation, so it only labels a passkey for its owner and never
 * decides whether an assertion is trusted. Whether a credential can leave its authenticator comes
 * from the backup flags instead: a credential created without the backup-eligible (BE) flag stays
 * on that one authenticator for its whole life (WebAuthn section 6.1.3).
 *
 * Every entry below was checked against two sources:
 * - FIDO Metadata Service 3.1.1, BLOB no. 311 (https://mds3.fidoalliance.org/): every Yubico
 *   entry with a FIDO certification (previews and release candidates left out), the three Windows
 *   Hello authenticators, Bitwarden and Dashlane. A model's enterprise, consumer and PIN variants
 *   share the family name the user sees on the device.
 * - passkeydeveloper/passkey-authenticator-aaguids `aaguid.json`, the community list the browser
 *   and platform vendors maintain, for the passkey providers that publish no MDS statement.
 */
const AUTHENTICATORS: readonly (readonly [name: string, aaguids: readonly string[]])[] = [
  ['Apple Passwords', ['fbfc3007-154e-4ecc-8c0b-6e020557d7bd']],
  ['Google Password Manager', ['ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4']],
  ['1Password', ['bada5566-a7aa-401f-bd96-45619a55120d']],
  ['Bitwarden', ['d548826e-79b4-db40-a3d8-11116f7e8349']],
  ['Dashlane', ['531126d6-e717-415c-9320-3d9aa6981239']],
  ['LastPass', ['b78a0a55-6ef8-d246-a042-ba0f6d55050c']],
  ['Proton Pass', ['50726f74-6f6e-5061-7373-50726f746f6e']],
  ['NordPass', ['b84e4048-15dc-4dd0-8640-f4f60813c8af']],
  ['Keeper', ['0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6']],
  ['Samsung Pass', ['53414d53-554e-4700-0000-000000000000']],
  ['Microsoft Password Manager', ['d3452668-01fd-4c12-926c-83a4204853aa']],
  ['KeePassXC', ['fdb141b2-5d84-443e-8a35-4698c205a502']],
  [
    'Windows Hello',
    [
      '08987058-cadc-4b81-b6e1-30de50dcbe96',
      '9ddd1817-af5a-4672-a2b9-3e3dd95000a9',
      '6028b017-b1d4-4c02-b4b3-afcdafc96bb2',
    ],
  ],
  ['Chrome on Mac', ['adce0002-35bc-c60a-648b-0b25f1f05503']],
  ['Edge on Mac', ['771b48fd-d3d4-4f74-9232-fc157ab0507a']],
  [
    'Security Key NFC by Yubico',
    [
      'a4e9fc6d-4cbe-4758-b8ba-37598bb5bbaa',
      'b7d3f68e-88a6-471e-9ecf-2df26d041ede',
      'e77e3c64-05e3-428b-8824-0cbeb04b829d',
    ],
  ],
  [
    'Security Key NFC by Yubico - Enterprise Edition',
    [
      '0bb43545-fd2c-4185-87dd-feb0b2916ace',
      '47ab2fb4-66ac-4184-9ae1-86be814012d5',
      '72c6b72d-8512-4c66-8359-9d3d10d9222f',
      '9ff4cc65-6154-4fff-ba09-9e2af7882ad2',
      'ed042a3a-4b22-4455-bb69-a267b652ae7e',
    ],
  ],
  [
    'Security Key by Yubico',
    [
      'b92c3f9a-c014-4056-887f-140a2501163b',
      'f8a011f3-8c0a-4d15-8006-17111f9edc7d',
    ],
  ],
  [
    'Security Key by Yubico with NFC',
    [
      '149a2021-8ef6-4133-96b8-81f8d5b7f1f5',
      '6d44ba9b-f6ec-2e49-b930-0c8fe920cb73',
    ],
  ],
  [
    'YubiKey 5 CCN Series with NFC',
    [
      '3aa78eb1-ddd8-46a8-a821-8f8ec57a7bd5',
      '3ec9c8d3-a5a7-415b-a7b5-f1d606368d3f',
      '4fc84f16-2545-4e53-b8fc-7bf4d7282a10',
      'eb7ef748-cbe0-4b40-b8f6-07bd2d592d35',
    ],
  ],
  [
    'YubiKey 5 FIPS Series',
    [
      '57f7de54-c807-4eab-b1c6-1c9be7984e92',
      '73bb0cd4-e502-49b8-9c6f-b59445bf720b',
      '905b4cb4-ed6f-4da9-92fc-45e0d4e9b5c7',
    ],
  ],
  [
    'YubiKey 5 FIPS Series with Lightning',
    [
      '3a662962-c6d4-4023-bebb-98ae92e78e20',
      '7b96457d-e3cd-432b-9ceb-c9fdd7ef7432',
      '85203421-48f9-4355-9bc8-8a53846e5083',
    ],
  ],
  [
    'YubiKey 5 FIPS Series with NFC',
    [
      '79f3c8ba-9e35-484b-8f47-53a5a0f5c630',
      'c1f9a0bc-1dd2-404a-b27f-8e29047a43fd',
      'fcc0118f-cd45-435b-8da1-9782b2da0715',
    ],
  ],
  [
    'YubiKey 5 Series',
    [
      '0a357157-9b18-4c8a-920e-d156e972b2f8',
      '19083c3d-8383-4b18-bc03-8f1c9ab2fd1b',
      '20ac7a17-c814-4833-93fe-539f0d5e3389',
      '4599062e-6926-4fe7-9566-9e8fb1aedaa0',
      '524de2de-982f-49b4-a769-2b5e3b73ad79',
      'cb69481e-8ff7-4039-93ec-0a2729a154a8',
      'ee882879-721c-4913-9775-3dfcce97072a',
      'ff4dac45-ede8-4ec2-aced-cf66103f4335',
    ],
  ],
  [
    'YubiKey 5 Series with Lightning',
    [
      '03012cb7-4fb2-42e7-9e8d-a81f10e2a5e9',
      '24673149-6c86-42e7-98d9-433fb5b73296',
      '3b24bf49-1d45-4484-a917-13175df0867b',
      'a02167b9-ae71-4ac7-9a07-06432ebb6f1c',
      'b90e7dc1-316e-4fee-a25a-56a666a670fe',
      'c3479970-e58a-4f70-836f-853bf42fb063',
      'c5ef55ff-ad9a-4b9f-b580-adebafe026d0',
    ],
  ],
  [
    'YubiKey 5 Series with NFC',
    [
      '0ebd9f2c-f685-441c-8c3e-a02a234a840a',
      '1ac71f64-468d-4fe0-bef1-0e5f2f551f18',
      '2fc0579f-8113-47ea-b116-bb5a8db9202a',
      '41e39911-c669-4811-b860-c6ad0b411b96',
      '662ef48a-95e2-4aaa-a6c1-5b9c40375824',
      '6ab56fad-881f-4a43-acb2-0be065924522',
      '7dab85a5-d16d-4eaf-a7ef-4c1385b151c5',
      '9a3f2abd-a73d-439c-9ee7-1b53a857eaa7',
      '9eb7eabc-9db5-49a1-b6c3-555a802093f4',
      'a25342c0-3cdc-4414-8e46-f4807fca511c',
      'b2c1a50b-dad8-4dc7-ba4d-0ce9597904bc',
      'd7781e5d-e353-46aa-afe2-3ca49f13332a',
      'f4ce5fc0-57d3-46f5-a736-efb7d5bc63b5',
      'fa2b99dc-9e39-4257-8f92-4a30d23c4118',
    ],
  ],
  [
    'YubiKey Bio Series - FIDO Edition',
    [
      '7409272d-1ff9-4e10-9fc9-ac0019c124fd',
      '83c47309-aabb-4108-8470-8be838b573cb',
      '8c39ee86-7f9a-4a95-9ba3-f6b097e5c2ee',
      '9dd8d593-2213-438a-97f8-d6b813d51c27',
      'ad08c78a-4e41-49b9-86a2-ac15b06899e2',
      'add92433-0d69-4026-8166-29b25bce64e9',
      'd8522d9f-575b-4866-88a9-ba99fa02f35b',
      'dd86a2da-86a0-4cbe-b462-4bd31f57bc6f',
    ],
  ],
  [
    'YubiKey Bio Series - Multi-protocol Edition',
    [
      '34744913-4f57-4e6e-a527-e9ec3c4b94e6',
      '58276709-bb4b-4bb3-baf1-60eea99282a7',
      '6ec5cff2-a0f9-4169-945b-f33b563f7b99',
      '7d1351a6-e097-4852-b8bf-c9ac5c9ce4a3',
      '90636e1f-ef82-43bf-bdcf-5255f139d12f',
      '97e6a830-c952-4740-95fc-7c78dc97ce47',
      '9806a2c8-c0da-478e-b4ca-620005d34182',
      'ba0a9266-40d8-4048-9786-d710b5474752',
      'dc5e949d-f939-43b3-9877-a85c7186b753',
    ],
  ],
];

const PROVIDER_BY_AAGUID: ReadonlyMap<string, string> = new Map(
  AUTHENTICATORS.flatMap(([name, aaguids]) => aaguids.map(aaguid => [aaguid, name] as const))
);

/**
 * Where a passkey lives: `synced` can be copied off its authenticator (BE set), `device_bound`
 * never leaves the authenticator it was created on (BE clear), `unknown` when the flags are
 * missing or contradict each other.
 */
export type PasskeyStorageKind = 'synced' | 'device_bound' | 'unknown';

export type PasskeyAuthenticator = {
  /** The model or passkey provider the AAGUID names, or null for an unlisted or zero AAGUID. */
  providerName: string | null;
  storageKind: PasskeyStorageKind;
  /** Whether the credential is bound to its one authenticator: only a `device_bound` one is. */
  isHardwareBound: boolean;
};

/** The name a passkey carries when its owner gave it none. */
export const DEFAULT_PASSKEY_NAME = 'Passkey';

/** Whether `name` is the generic default rather than a name the owner chose. */
export function isDefaultPasskeyName(name: string): boolean {
  return name.trim().toLowerCase() === DEFAULT_PASSKEY_NAME.toLowerCase();
}

function storageKindOf(
  backupEligible: boolean | null | undefined,
  backedUp: boolean | null | undefined
): PasskeyStorageKind {
  // The backup state (BS) may be set only on a backup-eligible credential, so BS without BE is a
  // malformed credential and is never counted as device-bound.
  if (backupEligible === false) return backedUp === true ? 'unknown' : 'device_bound';
  if (backupEligible === true || backedUp === true) return 'synced';
  return 'unknown';
}

/**
 * Describes a stored passkey from its AAGUID and backup flags. The AAGUID matches in any letter
 * case; the all-zero AAGUID, which an authenticator reports when it names no model, is unlisted.
 */
export function describePasskeyAuthenticator(passkey: {
  aaguid: string | null | undefined;
  backupEligible: boolean | null | undefined;
  backedUp?: boolean | null;
}): PasskeyAuthenticator {
  const providerName =
    typeof passkey.aaguid === 'string'
      ? (PROVIDER_BY_AAGUID.get(passkey.aaguid.trim().toLowerCase()) ?? null)
      : null;
  const storageKind = storageKindOf(passkey.backupEligible, passkey.backedUp);
  return { providerName, storageKind, isHardwareBound: storageKind === 'device_bound' };
}
