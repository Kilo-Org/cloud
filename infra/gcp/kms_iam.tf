# Service account grants on KMS keys.
locals {
  encrypt = "roles/cloudkms.cryptoKeyEncrypter"
  decrypt = "roles/cloudkms.cryptoKeyDecrypter"
  envelope_grants = {
    web_scm_encrypt      = { key = "scm-oauth", role = local.encrypt, account = "kilo_kms_web" }
    web_slack_encrypt    = { key = "slack-oauth", role = local.encrypt, account = "kilo_kms_web" }
    web_byoc_encrypt     = { key = "byoc-credentials", role = local.encrypt, account = "kilo_kms_web" }
    web_agent_encrypt    = { key = "cloud-agent-env", role = local.encrypt, account = "kilo_kms_web" }
    web_kiloclaw_encrypt = { key = "kiloclaw-env", role = local.encrypt, account = "kilo_kms_web" }
    web_slack_decrypt    = { key = "slack-oauth", role = local.decrypt, account = "kilo_kms_web" }
    git_scm_encrypt      = { key = "scm-oauth", role = local.encrypt, account = "kilo_kms_git_token_service" }
    git_scm_decrypt      = { key = "scm-oauth", role = local.decrypt, account = "kilo_kms_git_token_service" }
    agent_byoc_decrypt   = { key = "byoc-credentials", role = local.decrypt, account = "kilo_kms_cloud_agent_next" }
    agent_env_decrypt    = { key = "cloud-agent-env", role = local.decrypt, account = "kilo_kms_cloud_agent_next" }
    agent_env_encrypt    = { key = "cloud-agent-env", role = local.encrypt, account = "kilo_kms_cloud_agent_next" }
    kiloclaw_env_decrypt = { key = "kiloclaw-env", role = local.decrypt, account = "kilo_kms_kiloclaw" }
  }
  envelope_iam_members = {
    for name, grant in local.envelope_grants : name => {
      crypto_key_id = local.envelope_key_ids[grant.key]
      role          = grant.role
      member        = "serviceAccount:${local.unowned_service_accounts[grant.account].account_id}@kilocode.iam.gserviceaccount.com"
    }
  }

  unowned_kms_iam_members = merge(local.envelope_iam_members, {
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
  })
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
