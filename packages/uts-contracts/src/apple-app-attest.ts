/** Apple App Attest protocol values shared by the web and UTS verifiers (runtime-neutral). */

/** Apple App Attestation Root CA (`Apple_App_Attestation_Root_CA.pem`), DER body. */
export const APPLE_APP_ATTEST_ROOT: Uint8Array = Uint8Array.from(
  atob(
    'MIICITCCAaegAwIBAgIQC/O+DvHN0uD7jG5yH2IXmDAKBggqhkjOPQQDAzBSMSYwJAYDVQQDDB1BcHBsZSBBcHAgQXR0ZXN0' +
      'YXRpb24gUm9vdCBDQTETMBEGA1UECgwKQXBwbGUgSW5jLjETMBEGA1UECAwKQ2FsaWZvcm5pYTAeFw0yMDAzMTgxODMyNTNa' +
      'Fw00NTAzMTUwMDAwMDBaMFIxJjAkBgNVBAMMHUFwcGxlIEFwcCBBdHRlc3RhdGlvbiBSb290IENBMRMwEQYDVQQKDApBcHBs' +
      'ZSBJbmMuMRMwEQYDVQQIDApDYWxpZm9ybmlhMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAERTHhmLW07ATaFQIEVwTtT4dyctdh' +
      'NbJhFs/Ii2FdCgAHGbpphY3+d8qjuDngIN3WVhQUBHAoMeQ/cLiP1sOUtgjqK9auYen1mMEvRq9Sk3Jm5X8U62H+xTD3FE9T' +
      'gS41o0IwQDAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBSskRBTM72+aEH/pwyp5frq5eWKoTAOBgNVHQ8BAf8EBAMCAQYw' +
      'CgYIKoZIzj0EAwMDaAAwZQIwQgFGnByvsiVbpTKwSga0kP0e8EeDS4+sQmTvb7vn53O5+FRXgeLhpJ06ysC5PrOyAjEAp5U4' +
      'xDgEgllF7En3VcE3iexZZtKeYnpqtijVoyFraWVIyd/dganmrduC1bmTBGwD'
  ),
  char => char.charCodeAt(0)
);

export const APPLE_APP_ATTEST_ROOT_SHA256 =
  '1cb9823ba28ba6ad2d33a006941de2ae4f513ef1d4e831b9f7e0fa7b6242c932';

export type AppAttestEnvironment = 'production' | 'development';

export const APPLE_APP_ATTEST_AAGUIDS: Readonly<Record<AppAttestEnvironment, Uint8Array>> = {
  // `appattest` followed by seven zero bytes.
  production: new Uint8Array([...new TextEncoder().encode('appattest'), 0, 0, 0, 0, 0, 0, 0]),
  development: new TextEncoder().encode('appattestdevelop'),
};

export const APPLE_APP_ATTEST_NONCE_OID = '1.2.840.113635.100.8.2';

export const APPLE_APP_ATTEST_BUNDLE_VERSION_KEY = 'apple_bundle_version_01';
export const APPLE_APP_ATTEST_VALIDATION_CATEGORY_KEY = 'apple_validation_category_01';
