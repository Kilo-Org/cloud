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
    ignore_changes  = [build_command, dev_command, framework, ignore_command, install_command, output_directory, root_directory, git_repository]
  }
}
