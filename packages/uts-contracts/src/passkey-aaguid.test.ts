import { describe, expect, it } from 'vitest';
import { describePasskeyAuthenticator, isDefaultPasskeyName } from './passkey-aaguid';

const synced = { backupEligible: true, backedUp: true };
const deviceBound = { backupEligible: false, backedUp: false };

describe('describePasskeyAuthenticator', () => {
  it.each([
    ['fbfc3007-154e-4ecc-8c0b-6e020557d7bd', 'Apple Passwords'],
    ['ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', 'Google Password Manager'],
    ['bada5566-a7aa-401f-bd96-45619a55120d', '1Password'],
    ['d548826e-79b4-db40-a3d8-11116f7e8349', 'Bitwarden'],
    ['531126d6-e717-415c-9320-3d9aa6981239', 'Dashlane'],
    ['b78a0a55-6ef8-d246-a042-ba0f6d55050c', 'LastPass'],
    ['50726f74-6f6e-5061-7373-50726f746f6e', 'Proton Pass'],
    ['adce0002-35bc-c60a-648b-0b25f1f05503', 'Chrome on Mac'],
  ])('names the synced passkey provider %s as %s', (aaguid, providerName) => {
    expect(describePasskeyAuthenticator({ aaguid, ...synced })).toEqual({
      providerName,
      storageKind: 'synced',
      isHardwareBound: false,
    });
  });

  it.each([
    ['08987058-cadc-4b81-b6e1-30de50dcbe96', 'Windows Hello'],
    ['9ddd1817-af5a-4672-a2b9-3e3dd95000a9', 'Windows Hello'],
    ['6028b017-b1d4-4c02-b4b3-afcdafc96bb2', 'Windows Hello'],
    ['cb69481e-8ff7-4039-93ec-0a2729a154a8', 'YubiKey 5 Series'],
    ['ee882879-721c-4913-9775-3dfcce97072a', 'YubiKey 5 Series'],
    ['fa2b99dc-9e39-4257-8f92-4a30d23c4118', 'YubiKey 5 Series with NFC'],
    ['2fc0579f-8113-47ea-b116-bb5a8db9202a', 'YubiKey 5 Series with NFC'],
    ['a25342c0-3cdc-4414-8e46-f4807fca511c', 'YubiKey 5 Series with NFC'],
    ['73bb0cd4-e502-49b8-9c6f-b59445bf720b', 'YubiKey 5 FIPS Series'],
    ['c1f9a0bc-1dd2-404a-b27f-8e29047a43fd', 'YubiKey 5 FIPS Series with NFC'],
    ['d8522d9f-575b-4866-88a9-ba99fa02f35b', 'YubiKey Bio Series - FIDO Edition'],
    ['90636e1f-ef82-43bf-bdcf-5255f139d12f', 'YubiKey Bio Series - Multi-protocol Edition'],
    ['a4e9fc6d-4cbe-4758-b8ba-37598bb5bbaa', 'Security Key NFC by Yubico'],
    ['e77e3c64-05e3-428b-8824-0cbeb04b829d', 'Security Key NFC by Yubico'],
    ['149a2021-8ef6-4133-96b8-81f8d5b7f1f5', 'Security Key by Yubico with NFC'],
  ])('names the device-bound authenticator %s as %s', (aaguid, providerName) => {
    expect(describePasskeyAuthenticator({ aaguid, ...deviceBound })).toEqual({
      providerName,
      storageKind: 'device_bound',
      isHardwareBound: true,
    });
  });

  it('matches an AAGUID in any letter case and with surrounding space', () => {
    for (const aaguid of [
      'FBFC3007-154E-4ECC-8C0B-6E020557D7BD',
      ' fbfc3007-154e-4ecc-8c0b-6e020557d7bd ',
      'Fbfc3007-154e-4ecc-8C0B-6e020557d7bd',
    ]) {
      expect(describePasskeyAuthenticator({ aaguid, ...synced }).providerName).toBe(
        'Apple Passwords'
      );
    }
  });

  it('names no provider for the zero, an unlisted, a malformed or an absent AAGUID', () => {
    for (const aaguid of [
      '00000000-0000-0000-0000-000000000000',
      '2e5f3c1a-9b8d-4e6f-8a7b-1c2d3e4f5a6b',
      'not-a-uuid',
      '',
      null,
      undefined,
    ]) {
      expect(describePasskeyAuthenticator({ aaguid, ...deviceBound })).toEqual({
        providerName: null,
        storageKind: 'device_bound',
        isHardwareBound: true,
      });
    }
  });

  it('classifies storage from the backup flags alone, whatever the AAGUID names', () => {
    // A security key AAGUID on a backup-eligible credential is still synced: only BE decides.
    expect(
      describePasskeyAuthenticator({
        aaguid: 'cb69481e-8ff7-4039-93ec-0a2729a154a8',
        backupEligible: true,
        backedUp: false,
      })
    ).toEqual({ providerName: 'YubiKey 5 Series', storageKind: 'synced', isHardwareBound: false });
    expect(
      describePasskeyAuthenticator({
        aaguid: 'fbfc3007-154e-4ecc-8c0b-6e020557d7bd',
        backupEligible: false,
      })
    ).toEqual({
      providerName: 'Apple Passwords',
      storageKind: 'device_bound',
      isHardwareBound: true,
    });
  });

  it('never counts missing or contradictory flags as device-bound', () => {
    const kinds = (
      [
        [null, null],
        [undefined, undefined],
        [null, false],
        // Backed up without backup eligibility is a malformed credential.
        [false, true],
      ] as const
    ).map(([backupEligible, backedUp]) =>
      describePasskeyAuthenticator({ aaguid: null, backupEligible, backedUp })
    );
    for (const kind of kinds) {
      expect(kind).toEqual({ providerName: null, storageKind: 'unknown', isHardwareBound: false });
    }
    // A backed-up credential is backup-eligible even where BE itself was not recorded.
    expect(
      describePasskeyAuthenticator({ aaguid: null, backupEligible: null, backedUp: true })
    ).toEqual({ providerName: null, storageKind: 'synced', isHardwareBound: false });
  });
});

describe('isDefaultPasskeyName', () => {
  it('treats only the generic default, in any case and spacing, as unnamed', () => {
    expect(isDefaultPasskeyName('Passkey')).toBe(true);
    expect(isDefaultPasskeyName(' passkey ')).toBe(true);
    expect(isDefaultPasskeyName('PASSKEY')).toBe(true);
    expect(isDefaultPasskeyName('Work passkey')).toBe(false);
    expect(isDefaultPasskeyName('Laptop')).toBe(false);
  });
});
