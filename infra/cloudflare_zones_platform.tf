# Exhaustive Cloudflare Zones (7/7) and non-Bouncer Zero Trust Access Apps (3/3)
# in account e115e769bcdd4c3d66af59d3332cb394 (Bouncer Admin lives in Kilo-Org/bouncer/infra/).
# Note: Turnstile widgets (0x4AAAAAAB1etOa0J3__watr, 0x4AAAAAAGf6ms6rusQO-TwK) are intentionally
# excluded until OpenTofu KMS state encryption is enabled, because provider v5.30.0 persists
# Turnstile secret keys into state on Read/Import.
# Every resource MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  cloudflare_zones = {
    kiloapps_ai         = { id = "1417bcc629d528e478b1da6615ea3799", name = "kiloapps.ai" }
    kiloapps_io         = { id = "9f7103cbcadbe93a052c120f231e8507", name = "kiloapps.io" }
    kiloclaw_ai         = { id = "3edc43fcb932d0f7678af035a2dc1faf", name = "kiloclaw.ai" }
    kilosessions_ai     = { id = "947a49e543b03ac79e48ac4d37159165", name = "kilosessions.ai" }
    kilo_sts_dev        = { id = "9015982a6cbafaed20fc9ed84b5fdaca", name = "kilo-sts.dev" }
    kilousercontent_com = { id = "c37507f74abf24160449831e998a03cc", name = "kilousercontent.com" }
    pinchbench_com      = { id = "8db00ed640f6e40ff82a16a44fe664e6", name = "pinchbench.com" }
  }

  access_apps = {
    factory = {
      id     = "adc1dacf-ca34-4a5b-8426-249823782409"
      name   = "Factory"
      domain = "factory.kiloapps.io"
    }
    bench = {
      id     = "74328c7d-ee80-425b-b67b-469ee7084085"
      name   = "Bench"
      domain = "bench.kiloapps.io/*"
    }
    bench_ingest = {
      id     = "761c9687-0e45-422b-bbcb-7b366bd06765"
      name   = "Bench Ingest"
      domain = "bench-ingest.kiloapps.io/*"
    }
  }
}

import {
  for_each = local.cloudflare_zones
  to       = cloudflare_zone.all[each.key]
  id       = each.value.id
}

resource "cloudflare_zone" "all" {
  for_each = local.cloudflare_zones
  account = {
    id = var.cloudflare_account_id
  }
  name = each.value.name

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [type, paused, vanity_name_servers]
  }
}

import {
  for_each = local.access_apps
  to       = cloudflare_zero_trust_access_application.all[each.key]
  id       = "accounts/${var.cloudflare_account_id}/${each.value.id}"
}

resource "cloudflare_zero_trust_access_application" "all" {
  for_each   = local.access_apps
  account_id = var.cloudflare_account_id
  name       = each.value.name
  domain     = each.value.domain
  type       = "self_hosted"

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
