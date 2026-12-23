# Exhaustive Cloudflare Workers KV namespaces across Kilo-Org/cloud Workers.
# Every stateful resource MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  kv_namespaces = {
    auto_routing_config = {
      title = "AUTO_ROUTING_CONFIG"
      id    = "4316b8db31e347e19cfadad1b6386ad5"
    }
    git_token_cache = {
      title = "GITHUB_TOKEN_CACHE"
      id    = "ab4d777d134a43248639044613ea29ef"
    }
    kiloclaw_cache = {
      title = "KV_CLAW_CACHE"
      id    = "1f406d747ead4a5896b750c1000973e0"
    }
    o11y_alert_state = {
      title = "O11Y_ALERT_STATE"
      id    = "aef43060c5334b9995450a780eea94fb"
    }
    session_ingest_user_exists_cache = {
      title = "USER_EXISTS_CACHE"
      id    = "ab836697b6034a95beb92aceea474b10"
    }
    webhook_token_cache = {
      title = "WEBHOOK_TOKEN_CACHE"
      id    = "955e2717898c4ebabfece28a6b107940"
    }
    kilo_mcp_oauth_kv = {
      title = "kilo-mcp-oauth-kv"
      id    = "721f1acd452f4c7988319bfd36228500"
    }
    cloud_agent_next_repo_snapshots = {
      title = "cloud-agent-next-repo-snapshots"
      id    = "5afaf39c995e43cbb1322d0192e7599d"
    }
    cloud_agent_next_shared_sandbox_overrides = {
      title = "cloud-agent-next-shared-sandbox-overrides"
      id    = "e9e5b600c40c44cc9133b13336566c71"
    }
    comments = {
      title = "comments"
      id    = "490ef2a5daae46b1b6ad31366347403e"
    }
    deploy_auth_kv = {
      title = "DEPLOY_AUTH_KV"
      id    = "c8d39d486e4246eb8784744bf24b9909"
    }
    user_cache_kv = {
      title = "USER_CACHE_KV"
      id    = "c92d83fa280c4e07963bd3f0c6b00ff1"
    }
  }
}

import {
  for_each = local.kv_namespaces
  to       = cloudflare_workers_kv_namespace.all[each.key]
  id       = "${var.cloudflare_account_id}/${each.value.id}"
}

resource "cloudflare_workers_kv_namespace" "all" {
  for_each   = local.kv_namespaces
  account_id = var.cloudflare_account_id
  title      = each.value.title

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [title]
  }
}
