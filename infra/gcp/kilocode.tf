# Non-kwf GCP resources in project `kilocode` (1000529458754).
# `kilo-workflow` owns its own Pulumi stack (`gs://kwf-pulumi-state-kilocode`);
# this OpenTofu root adopts shared/cloud-owned WIF pools, GCS buckets, KMS, and AR repos.

locals {
  wif_pools = toset([
    "infisical-org",
    "opentofu-cloud-iac",
    "cloudflare-workers",
    "github-relay-deploy",
    "vercel-oidc",
    "d317-cloud-ci-oob",
    "kilo-pqc-signing",
  ])

  gcs_buckets = {
    "kilo-cloud-opentofu-state" = "US-CENTRAL1"
    "kilocode-data-exports"     = "US-CENTRAL1"
  }
}

import {
  for_each = local.wif_pools
  to       = google_iam_workload_identity_pool.all[each.key]
  id       = "projects/kilocode/locations/global/workloadIdentityPools/${each.key}"
}

resource "google_iam_workload_identity_pool" "all" {
  for_each                  = local.wif_pools
  project                   = "kilocode"
  workload_identity_pool_id = each.key

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}

import {
  for_each = local.gcs_buckets
  to       = google_storage_bucket.all[each.key]
  id       = "kilocode/${each.key}"
}

resource "google_storage_bucket" "all" {
  for_each                    = local.gcs_buckets
  project                     = "kilocode"
  name                        = each.key
  location                    = each.value
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}

import {
  to = google_artifact_registry_repository.vscode_stats
  id = "projects/kilocode/locations/us-central1/repositories/vscode-stats"
}

resource "google_artifact_registry_repository" "vscode_stats" {
  project       = "kilocode"
  location      = "us-central1"
  repository_id = "vscode-stats"
  format        = "DOCKER"

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}

import {
  to = google_kms_key_ring.opentofu_iac
  id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac"
}

resource "google_kms_key_ring" "opentofu_iac" {
  project  = "kilocode"
  location = "us-central1"
  name     = "opentofu-iac"

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}

import {
  to = google_kms_crypto_key.opentofu_state
  id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
}

resource "google_kms_crypto_key" "opentofu_state" {
  name     = "state"
  key_ring = google_kms_key_ring.opentofu_iac.id

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
