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

variable "d1_replication" {
  type     = map(string)
  nullable = false
  validation {
    condition = (
      toset(keys(var.d1_replication)) == toset(keys(local.d1_databases)) &&
      alltrue([for mode in values(var.d1_replication) : contains(["disabled", "auto"], mode)])
    )
    error_message = "Set read replication to disabled or auto for exactly the databases in d1_databases."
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
    mode = var.d1_replication[each.key]
  }

  lifecycle {
    prevent_destroy = true
    postcondition {
      condition     = self.id == each.value.id
      error_message = "D1 database ID does not match the declared inventory. Check the state binding."
    }
  }
}
