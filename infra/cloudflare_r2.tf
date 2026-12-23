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
    all_user_projects = {
      name         = "all-user-projects"
      jurisdiction = "default"
    }
    app_builder_assets = {
      name         = "app-builder-assets"
      jurisdiction = "default"
    }
    app_builder_chat_images = {
      name         = "app-builder-chat-images"
      jurisdiction = "default"
    }
    app_builder_templates = {
      name         = "app-builder-templates"
      jurisdiction = "default"
    }
    cache = {
      name         = "cache"
      jurisdiction = "default"
    }
    factory_outputs = {
      name         = "factory-outputs"
      jurisdiction = "default"
    }
    hightouch_storage = {
      name         = "hightouch-storage"
      jurisdiction = "default"
    }
    kilo_bench_prod = {
      name         = "kilo-bench-prod"
      jurisdiction = "default"
    }
    kilo_context = {
      name         = "kilo-context"
      jurisdiction = "default"
    }
    kilo_context_workspace = {
      name         = "kilo-context-workspace"
      jurisdiction = "default"
    }
    kiloclaw_data = {
      name         = "kiloclaw-data"
      jurisdiction = "default"
    }
    kiloclaw_data_export = {
      name         = "kiloclaw-data-export"
      jurisdiction = "default"
    }
    nteract_pages_libraries = {
      name         = "nteract-pages-libraries"
      jurisdiction = "default"
    }
    o11y_data_export = {
      name         = "o11y-data-export"
      jurisdiction = "default"
    }
    stripe_pdfs = {
      name         = "stripe-pdfs"
      jurisdiction = "default"
    }
    supermassive_black_hole_raw = {
      name         = "supermassive-black-hole-raw"
      jurisdiction = "default"
    }
    support_bot_docs = {
      name         = "support-bot-docs"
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
