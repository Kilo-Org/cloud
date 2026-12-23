# Exhaustive Cloudflare D1 databases across Kilo-Org/cloud Workers
# (pages-auth and pages-usage live in infra/cloudflare_pages.tf).
# Every stateful resource MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  d1_databases = {
    auto_routing_benchmark = {
      name = "auto-routing-benchmark"
      id   = "92f2c88a-5ee6-4fd0-b118-75bd141b5cac"
    }
    pages_dev_auth = {
      name = "pages-dev-auth"
      id   = "13db1af4-e01e-447d-ae51-cc37625d5f77"
    }
    pages_dev_usage = {
      name = "pages-dev-usage"
      id   = "8691d489-5105-49f4-bbec-63ecbca319e9"
    }
  }
}

import {
  for_each = local.d1_databases
  to       = cloudflare_d1_database.all[each.key]
  id       = "${var.cloudflare_account_id}/${each.value.id}"
}

resource "cloudflare_d1_database" "all" {
  for_each   = local.d1_databases
  account_id = var.cloudflare_account_id
  name       = each.value.name

  lifecycle {
    prevent_destroy = true
  }
}
