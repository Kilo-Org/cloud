# Non-kwf GCP resources in project `kilocode` (1000529458754).
# Full attribute declarations (no ignore_changes = all); `kilo-workflow` owns its own Pulumi stack.

locals {
  wif_pools = {
    infisical-org = {
      display_name = "Infisical"
      description  = null
    }
    opentofu-cloud-iac = {
      display_name = "OpenTofu IaC for Kilo-Org/cloud"
      description  = null
    }
    cloudflare-workers = {
      display_name = "Cloudflare Workers Federated"
      description  = "Workload Identity Pool for Cloudflare Workers native federated_credentials (/federated issuer only)"
    }
    github-relay-deploy = {
      display_name = "GitHub App Relay Deploy"
      description  = "Keyless OIDC federation for Kilo-Org/cloud deploy-production.yml deploying services/github-app-relay"
    }
    vercel-oidc = {
      display_name = "Vercel OIDC"
      description  = "Vercel OIDC federation for keyless GCP access (apps/web Play Integrity + Play Publisher)"
    }
    d317-cloud-ci-oob = {
      display_name = "Cloud CI independent monitors"
      description  = null
    }
    kilo-pqc-signing = {
      display_name = "Kilo PQC Artifact Signing"
      description  = null
    }
  }

  gcs_buckets = {
    kilo-cloud-opentofu-state = {
      location     = "US-CENTRAL1"
      versioning   = true
      kms_key_name = null
    }
    kilocode-data-exports = {
      location     = "US"
      versioning   = false
      kms_key_name = "projects/kilocode/locations/us/keyRings/kilo-gcs-cmek/cryptoKeys/data-exports"
    }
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
  display_name              = each.value.display_name
  description               = each.value.description

  lifecycle {
    prevent_destroy = true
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
  location                    = each.value.location
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  dynamic "versioning" {
    for_each = each.value.versioning ? [1] : []
    content {
      enabled = true
    }
  }

  dynamic "encryption" {
    for_each = each.value.kms_key_name != null ? [each.value.kms_key_name] : []
    content {
      default_kms_key_name = encryption.value
    }
  }

  lifecycle {
    prevent_destroy = true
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
  description   = "VS Code Stats Tracker"
  format        = "DOCKER"
  mode          = "STANDARD_REPOSITORY"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_key_ring.opentofu_iac
  id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac"
}

resource "google_kms_key_ring" "opentofu_iac" {
  project  = "kilocode"
  name     = "opentofu-iac"
  location = "us-central1"

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = google_kms_crypto_key.opentofu_state
  id = "projects/kilocode/locations/us-central1/keyRings/opentofu-iac/cryptoKeys/state"
}

resource "google_kms_crypto_key" "opentofu_state" {
  name     = "state"
  key_ring = google_kms_key_ring.opentofu_iac.id
  purpose  = "ENCRYPT_DECRYPT"

  lifecycle {
    prevent_destroy = true
  }
}
