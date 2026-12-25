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
      name                  = "pages-dev-auth"
      id                    = "13db1af4-e01e-447d-ae51-cc37625d5f77"
      read_replication_mode = "auto"
    }
    pages_dev_usage = {
      name                  = "pages-dev-usage"
      id                    = "8691d489-5105-49f4-bbec-63ecbca319e9"
      read_replication_mode = "auto"
    }
    factory = {
      name = "factory"
      id   = "0bd33dbb-88ce-4a67-8827-4bd47449da27"
    }
    zcorp_factory = {
      name = "zcorp-factory"
      id   = "9ab30fcf-6060-4629-b088-0aa38235ae7a"
    }
    kilo_bench_prod = {
      name = "kilo-bench-prod"
      id   = "58b26979-7e2f-45c7-b6af-ca104a0b287c"
    }
    abuse_rules_db = {
      name = "abuse_rules_db"
      id   = "2b0fde69-21b7-424e-aef8-726a527cd00c"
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

  read_replication = {
    mode = lookup(each.value, "read_replication_mode", "disabled")
  }

  lifecycle {
    prevent_destroy = true
  }
}
