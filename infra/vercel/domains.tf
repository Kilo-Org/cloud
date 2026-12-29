# Domains attached to each project. No OpenTofu root manages the DNS of kilo.ai and kilocode.ai.

locals {
  project_domains = {
    "api.kilo.ai"             = { project = "kilocode_app", redirect = null, redirect_status_code = null }
    "api.kilocode.ai"         = { project = "kilocode_app", redirect = null, redirect_status_code = null }
    "app.kilo.ai"             = { project = "kilocode_app", redirect = null, redirect_status_code = null }
    "app.kilocode.ai"         = { project = "kilocode_app", redirect = "app.kilo.ai", redirect_status_code = 307 }
    "global-api.kilo.ai"      = { project = "kilocode_app", redirect = null, redirect_status_code = null }
    "kilocode-app.vercel.app" = { project = "kilocode_app", redirect = null, redirect_status_code = null }

    "ai-gateway.kilo.ai"             = { project = "kilocode_ai_gateway", redirect = null, redirect_status_code = null }
    "kilocode-ai-gateway.vercel.app" = { project = "kilocode_ai_gateway", redirect = null, redirect_status_code = null }

    "kilocode-ai-gateway-secure-proxy.vercel.app" = { project = "kilocode_ai_gateway_secure_proxy", redirect = null, redirect_status_code = null }

    "docs.kilo.ai"                = { project = "kilocode_landing", redirect = null, redirect_status_code = null }
    "docs.kilocode.ai"            = { project = "kilocode_landing", redirect = null, redirect_status_code = null }
    "get.kilocode.ai"             = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }
    "kilo.ai"                     = { project = "kilocode_landing", redirect = null, redirect_status_code = null }
    "kilocode-landing.vercel.app" = { project = "kilocode_landing", redirect = null, redirect_status_code = null }
    "kilocode.ai"                 = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }
    "landing.kilocode.ai"         = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }
    "learn.kilo.ai"               = { project = "kilocode_landing", redirect = "docs.kilo.ai", redirect_status_code = 301 }
    "path.kilo.ai"                = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }
    "www.kilo.ai"                 = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }
    "www.kilocode.ai"             = { project = "kilocode_landing", redirect = "kilo.ai", redirect_status_code = 308 }

    "community-contributions-dashboard.vercel.app" = { project = "community_contributions_dashboard", redirect = null, redirect_status_code = null }
  }
}

import {
  for_each = local.project_domains
  to       = vercel_project_domain.all[each.key]
  id       = "${var.vercel_team_id}/${local.vercel_project_ids[each.value.project]}/${each.key}"
}

resource "vercel_project_domain" "all" {
  for_each             = local.project_domains
  project_id           = local.vercel_projects[each.value.project]
  domain               = each.key
  redirect             = each.value.redirect
  redirect_status_code = each.value.redirect_status_code

  lifecycle {
    prevent_destroy = true
  }
}
