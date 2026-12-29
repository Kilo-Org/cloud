# Cloudflare zones and non-Bouncer Zero Trust Access apps in account
# e115e769bcdd4c3d66af59d3332cb394 (Bouncer Admin lives in Kilo-Org/bouncer/infra/).
# Kilo-Org/bouncer/infra/cloudflare-private/ declares the zones pinchbench.com and kilo-sts.dev,
# the DNS records of all zones, zone settings, rulesets and the dashboard "SSO App".
# Records of Worker custom domains stay with Wrangler.
# Turnstile widgets stay out: the provider would store their secrets in the state.
# Every resource MUST keep `lifecycle { prevent_destroy = true }`.

locals {
  cloudflare_zones = {
    kiloapps_ai         = { id = "1417bcc629d528e478b1da6615ea3799", name = "kiloapps.ai" }
    kiloapps_io         = { id = "9f7103cbcadbe93a052c120f231e8507", name = "kiloapps.io" }
    kiloclaw_ai         = { id = "3edc43fcb932d0f7678af035a2dc1faf", name = "kiloclaw.ai" }
    kilosessions_ai     = { id = "947a49e543b03ac79e48ac4d37159165", name = "kilosessions.ai" }
    kilousercontent_com = { id = "c37507f74abf24160449831e998a03cc", name = "kilousercontent.com" }
  }

  access_apps = {
    factory = {
      id     = "adc1dacf-ca34-4a5b-8426-249823782409"
      name   = "Factory"
      domain = "factory.kiloapps.io"
      # App-scoped policy "Kilo employees" (allow, email domain kilocode.ai). The provider
      # can only reference it by ID, so its rule is not drift-checked.
      policy_ids                = ["824c18e1-32c6-4fa2-a7f2-bd33585c3c17"]
      service_auth_401_redirect = null
    }
    bench = {
      id                        = "74328c7d-ee80-425b-b67b-469ee7084085"
      name                      = "Bench"
      domain                    = "bench.kiloapps.io/*"
      policy_ids                = [cloudflare_zero_trust_access_policy.allow_employees.id]
      service_auth_401_redirect = true
    }
    bench_ingest = {
      id     = "761c9687-0e45-422b-bbcb-7b366bd06765"
      name   = "Bench Ingest"
      domain = "bench-ingest.kiloapps.io/*"
      policy_ids = [
        cloudflare_zero_trust_access_policy.allow_employees.id,
        cloudflare_zero_trust_access_policy.bench_ingest_service_auth.id,
      ]
      service_auth_401_redirect = true
    }
  }
}

import {
  to = cloudflare_zero_trust_access_policy.allow_employees
  id = "${var.cloudflare_account_id}/77c039ee-7111-462c-9a01-22f932b16393"
}

resource "cloudflare_zero_trust_access_policy" "allow_employees" {
  account_id       = var.cloudflare_account_id
  name             = "Allow Employees"
  decision         = "allow"
  session_duration = "24h"

  include = [
    { email_domain = { domain = "kilocode.ai" } },
    { email_domain = { domain = "anaconda.com" } },
  ]

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_zero_trust_access_policy.bench_ingest_service_auth
  id = "${var.cloudflare_account_id}/f785b7d4-5084-4c8e-a2e0-858ee6a7cb98"
}

resource "cloudflare_zero_trust_access_policy" "bench_ingest_service_auth" {
  account_id = var.cloudflare_account_id
  name       = "Kilo Bench Ingest Service Auth"
  decision   = "non_identity"

  include = [
    { service_token = { token_id = "7eaef67a-b8f0-4887-a694-14c1a342def4" } },
  ]

  lifecycle {
    prevent_destroy = true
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
  for_each                   = local.access_apps
  account_id                 = var.cloudflare_account_id
  name                       = each.value.name
  domain                     = each.value.domain
  type                       = "self_hosted"
  session_duration           = "24h"
  allowed_idps               = ["5b3b6c70-9365-48a7-8259-841499910bac"]
  app_launcher_visible       = true
  auto_redirect_to_identity  = true
  http_only_cookie_attribute = true
  service_auth_401_redirect  = each.value.service_auth_401_redirect

  destinations = [
    { type = "public", uri = each.value.domain },
  ]

  policies = [
    for i, policy_id in each.value.policy_ids : { id = policy_id, precedence = i + 1 }
  ]

  lifecycle {
    prevent_destroy = true
  }
}
