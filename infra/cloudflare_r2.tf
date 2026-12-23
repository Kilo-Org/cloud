# Exhaustive Cloudflare R2 buckets across Kilo-Org/cloud Workers and Vercel apps
# (pages-assets lives in infra/cloudflare_pages.tf).
# Every stateful resource MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  r2_buckets = {
    kilo_audit_archive = {
      name         = "kilo-audit-archive"
      jurisdiction = "eu"
    }
    kilocode_sessions = {
      name         = "kilocode-sessions"
      jurisdiction = "default"
    }
    cloud_agent_workspace_artifacts = {
      name         = "cloud-agent-workspace-artifacts"
      jurisdiction = "default"
    }
    kilo_chat_media = {
      name         = "kilo-chat-media"
      jurisdiction = "default"
    }
    session_ingest_staging = {
      name         = "session-ingest-staging"
      jurisdiction = "default"
    }
    session_sync = {
      name         = "session-sync"
      jurisdiction = "default"
    }
    user_data_export = {
      name         = "user-data-export"
      jurisdiction = "default"
    }
    pages_dev_assets = {
      name         = "pages-dev-assets"
      jurisdiction = "default"
    }
    cloud_agent_attachments = {
      name         = "cloud-agent-attachments"
      jurisdiction = "default"
    }
    cloud_agent_runtime = {
      name         = "cloud-agent-runtime"
      jurisdiction = "default"
    }
    kilocode_cli_sessions = {
      name         = "kilocode-cli-sessions"
      jurisdiction = "default"
    }
    ai_gateway_api_request_log = {
      name         = "ai-gateway-api-request-log"
      jurisdiction = "default"
    }
    ai_gateway_provider_metadata = {
      name         = "ai-gateway-provider-metadata"
      jurisdiction = "default"
    }
    webhook_events = {
      name         = "webhook-events"
      jurisdiction = "default"
    }
  }
}

import {
  for_each = local.r2_buckets
  to       = cloudflare_r2_bucket.all[each.key]
  id       = "${var.cloudflare_account_id}/${each.value.name}/${each.value.jurisdiction}"
}

resource "cloudflare_r2_bucket" "all" {
  for_each     = local.r2_buckets
  account_id   = var.cloudflare_account_id
  name         = each.value.name
  jurisdiction = each.value.jurisdiction

  lifecycle {
    prevent_destroy = true
  }
}
