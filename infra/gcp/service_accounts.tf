# Service accounts in project `kilocode` not managed by kilo-workflow.
locals {
  unowned_service_accounts = {
    d317_oob_main_failure = {
      account_id   = "d317-oob-main-failure"
      display_name = "Cloud CI independent main-failure"
      description  = null
    }
    d317_oob_prod_failure = {
      account_id   = "d317-oob-prod-failure"
      display_name = "Cloud CI independent prod-failure"
      description  = null
    }
    d317_oob_sts_watch_health = {
      account_id   = "d317-oob-sts-watch-health"
      display_name = "Cloud CI independent sts-watch-health"
      description  = null
    }
    d317_oob_sts_watch = {
      account_id   = "d317-oob-sts-watch"
      display_name = "Cloud CI independent sts-watch"
      description  = null
    }
    github_relay_deploy = {
      account_id   = "github-relay-deploy"
      display_name = "GitHub App Relay Deploy"
      description  = "Deploys services/github-app-relay to the github-relay VM via IAP SSH and OS Login"
    }
    google_run_runner = {
      account_id   = "google-cloud-run-runner"
      display_name = "google-cloud-run-runner"
      description  = null
    }
    kilo_kms_cloud_agent_next = {
      account_id   = "kilo-kms-cloud-agent-next"
      display_name = "Kilo envelope KMS (kilo-kms-cloud-agent-next)"
      description  = null
    }
    kilo_kms_git_token_service = {
      account_id   = "kilo-kms-git-token-service"
      display_name = "Kilo envelope KMS (kilo-kms-git-token-service)"
      description  = null
    }
    kilo_kms_kiloclaw = {
      account_id   = "kilo-kms-kiloclaw"
      display_name = "Kilo KMS KiloClaw Decrypter"
      description  = null
    }
    kilo_kms_web = {
      account_id   = "kilo-kms-web"
      display_name = "Kilo envelope KMS (kilo-kms-web)"
      description  = null
    }
    opentofu_cloud_iac = {
      account_id   = "opentofu-cloud-iac"
      display_name = "OpenTofu IaC for Kilo-Org/cloud"
      description  = null
    }
    opentofu_drift = {
      account_id   = "opentofu-drift"
      display_name = "OpenTofu daily drift checks (read-only)"
      description  = null
    }
    pqc_sbom_signer = {
      account_id   = "pqc-sbom-signer"
      display_name = "Kilo PQC SBOM ML-DSA-87 Signer"
      description  = null
    }
    seo_reporter = {
      account_id   = "seo-reporter"
      display_name = "seo-reporter"
      description  = null
    }
    supabase_postgres = {
      account_id   = "supabase-postgres"
      display_name = "supabase-postgres"
      description  = null
      disabled     = true
    }
    vscode_stats_bigquery = {
      account_id   = "vscode-stats-bigquery"
      display_name = "vscode-stats-bigquery"
      description  = "Writes to bigquery our vscode data daily"
    }
    vscode_stats_tracker = {
      account_id   = "vscode-stats-tracker"
      display_name = "VSCode Stats Tracker Service Account"
      description  = "Service account for VSCode Stats Tracker application"
    }
  }
}

import {
  for_each = local.unowned_service_accounts
  to       = google_service_account.unowned[each.key]
  id       = "projects/kilocode/serviceAccounts/${each.value.account_id}@kilocode.iam.gserviceaccount.com"
}

resource "google_service_account" "unowned" {
  for_each     = local.unowned_service_accounts
  project      = "kilocode"
  account_id   = each.value.account_id
  display_name = each.value.display_name
  description  = each.value.description
  disabled     = try(each.value.disabled, false)

  lifecycle {
    prevent_destroy = true
  }
}
