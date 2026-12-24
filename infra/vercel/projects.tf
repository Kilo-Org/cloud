# Exhaustive Vercel projects for Kilo-Org/cloud (team_ItxRShuUkJaEd9GmXMEEgunb).
# Non-secret env vars stay owned by config/env/vercel.yaml + reconcile-env-vars.yml.
# Every project MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  vercel_projects = {
    kilocode_app = {
      name = "kilocode-app"
      id   = "prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR"
    }
    kilocode_ai_gateway = {
      name = "kilocode-ai-gateway"
      id   = "prj_cFtsRYRBCm4qa8D35LC2j183FohC"
    }
    kilocode_ai_gateway_secure_proxy = {
      name = "kilocode-ai-gateway-secure-proxy"
      id   = "prj_7DqM6zcZkUdAwNXLciEtmQBBYjVd"
    }
    kilocode_landing = {
      name = "kilocode-landing"
      id   = "prj_Z7Vq949IRB5i3VG2moWvHC76yTff"
    }
    community_contributions_dashboard = {
      name = "community-contributions-dashboard"
      id   = "prj_j1M0yZxZAzrUrEH7cCK89ifvHmrm"
    }
    kilocode_legacy = {
      name = "kilocode-legacy"
      id   = "prj_iGmNl2t9tMQbxzsO6beeTn4LLIwg"
    }
    kilocode_global_app = {
      name = "kilocode-global-app"
      id   = "prj_6fLUNUuIEpERH9Al1V4U17SdHAnK"
    }
  }
}

import {
  for_each = local.vercel_projects
  to       = vercel_project.all[each.key]
  id       = "${var.vercel_team_id}/${each.value.id}"
}

resource "vercel_project" "all" {
  for_each = local.vercel_projects
  name     = each.value.name
  team_id  = var.vercel_team_id

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
