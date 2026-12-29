# KMS key rings and keys not managed by kilo-workflow.
locals {
  envelope_key_ring_id = "projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes"
  envelope_key_ids = {
    for name in ["scm-oauth", "slack-oauth", "byoc-credentials", "cloud-agent-env", "kiloclaw-env"] :
    name => "${local.envelope_key_ring_id}/cryptoKeys/${name}"
  }
}

import {
  to = google_kms_key_ring.europe_west3_kilo_envelopes
  id = local.envelope_key_ring_id
}

resource "google_kms_key_ring" "europe_west3_kilo_envelopes" {
  project  = "kilocode"
  name     = "kilo-envelopes"
  location = "europe-west3"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  for_each = local.envelope_key_ids
  to       = google_kms_crypto_key.europe_west3_envelopes[each.key]
  id       = each.value
}

resource "google_kms_crypto_key" "europe_west3_envelopes" {
  for_each                   = local.envelope_key_ids
  name                       = each.key
  key_ring                   = google_kms_key_ring.europe_west3_kilo_envelopes.id
  purpose                    = "ENCRYPT_DECRYPT"
  rotation_period            = "7776000s"
  destroy_scheduled_duration = "2592000s"
  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_key_ring.us_central1_kilo_gcs_cmek
  id = "projects/kilocode/locations/us-central1/keyRings/kilo-gcs-cmek"
}

resource "google_kms_key_ring" "us_central1_kilo_gcs_cmek" {
  project  = "kilocode"
  name     = "kilo-gcs-cmek"
  location = "us-central1"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_crypto_key.us_central1_pulumi_state
  id = "projects/kilocode/locations/us-central1/keyRings/kilo-gcs-cmek/cryptoKeys/pulumi-state"
}

resource "google_kms_crypto_key" "us_central1_pulumi_state" {
  name            = "pulumi-state"
  key_ring        = google_kms_key_ring.us_central1_kilo_gcs_cmek.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = "7776000s"
  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_key_ring.us_kilo_gcs_cmek
  id = "projects/kilocode/locations/us/keyRings/kilo-gcs-cmek"
}

resource "google_kms_key_ring" "us_kilo_gcs_cmek" {
  project  = "kilocode"
  name     = "kilo-gcs-cmek"
  location = "us"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_crypto_key.us_data_exports
  id = "projects/kilocode/locations/us/keyRings/kilo-gcs-cmek/cryptoKeys/data-exports"
}

resource "google_kms_crypto_key" "us_data_exports" {
  name            = "data-exports"
  key_ring        = google_kms_key_ring.us_kilo_gcs_cmek.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = "7776000s"
  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_key_ring.global_kilo_pqc_signing
  id = "projects/kilocode/locations/global/keyRings/kilo-pqc-signing"
}

resource "google_kms_key_ring" "global_kilo_pqc_signing" {
  project  = "kilocode"
  name     = "kilo-pqc-signing"
  location = "global"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_crypto_key.global_release_mldsa87
  id = "projects/kilocode/locations/global/keyRings/kilo-pqc-signing/cryptoKeys/release-mldsa87"
}

resource "google_kms_crypto_key" "global_release_mldsa87" {
  name     = "release-mldsa87"
  key_ring = google_kms_key_ring.global_kilo_pqc_signing.id
  purpose  = "ASYMMETRIC_SIGN"
  version_template {
    algorithm        = "PQ_SIGN_ML_DSA_87"
    protection_level = "SOFTWARE"
  }

  lifecycle {
    prevent_destroy = true
  }
}
