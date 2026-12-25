# Service account grants on KMS keys; kilo-envelopes IAM is managed by
# scripts/security/setup-gcp-kms-envelopes.sh.
locals {
  unowned_kms_iam_members = {
    opentofu_state = {
      crypto_key_id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
      role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
      member        = "serviceAccount:opentofu-cloud-iac@kilocode.iam.gserviceaccount.com"
    }
    opentofu_drift_state = {
      crypto_key_id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
      role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
      member        = "serviceAccount:opentofu-drift@kilocode.iam.gserviceaccount.com"
    }
    us_central1_pulumi_state_gs = {
      crypto_key_id = "projects/kilocode/locations/us-central1/keyRings/kilo-gcs-cmek/cryptoKeys/pulumi-state"
      role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
      member        = "serviceAccount:service-1000529458754@gs-project-accounts.iam.gserviceaccount.com"
    }
    us_data_exports_gs = {
      crypto_key_id = "projects/kilocode/locations/us/keyRings/kilo-gcs-cmek/cryptoKeys/data-exports"
      role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
      member        = "serviceAccount:service-1000529458754@gs-project-accounts.iam.gserviceaccount.com"
    }
    pqc_sbom_signer = {
      crypto_key_id = "projects/kilocode/locations/global/keyRings/kilo-pqc-signing/cryptoKeys/release-mldsa87"
      role          = "roles/cloudkms.signerVerifier"
      member        = "serviceAccount:pqc-sbom-signer@kilocode.iam.gserviceaccount.com"
    }
  }
}

import {
  for_each = local.unowned_kms_iam_members
  to       = google_kms_crypto_key_iam_member.unowned[each.key]
  id       = "${each.value.crypto_key_id} ${each.value.role} ${each.value.member}"
}

resource "google_kms_crypto_key_iam_member" "unowned" {
  for_each      = local.unowned_kms_iam_members
  crypto_key_id = each.value.crypto_key_id
  role          = each.value.role
  member        = each.value.member

  lifecycle {
    prevent_destroy = true
  }
}
