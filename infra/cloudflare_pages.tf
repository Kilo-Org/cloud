# Stateful Cloudflare resources for Kilo Pages production.
# Every stateful resource MUST keep `lifecycle { prevent_destroy = true }`.

import {
  to = cloudflare_d1_database.pages_auth
  id = "e115e769bcdd4c3d66af59d3332cb394/a0d01d25-7f79-4b1a-b8bb-27630082f219"
}

resource "cloudflare_d1_database" "pages_auth" {
  account_id = var.cloudflare_account_id
  name       = "pages-auth"

  read_replication = {
    mode = "disabled"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_d1_database.pages_usage
  id = "e115e769bcdd4c3d66af59d3332cb394/b341a253-7cff-414c-a65a-7c841c2a649a"
}

resource "cloudflare_d1_database" "pages_usage" {
  account_id = var.cloudflare_account_id
  name       = "pages-usage"

  read_replication = {
    mode = "disabled"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_d1_database.pages_auth_enam
  id = "e115e769bcdd4c3d66af59d3332cb394/d07eac28-45e4-49b3-92a3-d306418d0cf8"
}

resource "cloudflare_d1_database" "pages_auth_enam" {
  account_id = var.cloudflare_account_id
  name       = "pages-auth-enam"

  read_replication = {
    mode = "auto"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_d1_database.pages_usage_enam
  id = "e115e769bcdd4c3d66af59d3332cb394/00bfb60a-e0f6-4751-b140-f19ef18f34ae"
}

resource "cloudflare_d1_database" "pages_usage_enam" {
  account_id = var.cloudflare_account_id
  name       = "pages-usage-enam"

  read_replication = {
    mode = "auto"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_d1_database.pages_dev_auth
  id = "e115e769bcdd4c3d66af59d3332cb394/13db1af4-e01e-447d-ae51-cc37625d5f77"
}

resource "cloudflare_d1_database" "pages_dev_auth" {
  account_id = var.cloudflare_account_id
  name       = "pages-dev-auth"

  read_replication = {
    mode = "auto"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_d1_database.pages_dev_usage
  id = "e115e769bcdd4c3d66af59d3332cb394/8691d489-5105-49f4-bbec-63ecbca319e9"
}

resource "cloudflare_d1_database" "pages_dev_usage" {
  account_id = var.cloudflare_account_id
  name       = "pages-dev-usage"

  read_replication = {
    mode = "auto"
  }

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = cloudflare_r2_bucket.pages_assets
  id = "e115e769bcdd4c3d66af59d3332cb394/pages-assets/default"
}

resource "cloudflare_r2_bucket" "pages_assets" {
  account_id   = var.cloudflare_account_id
  name         = "pages-assets"
  jurisdiction = "default"

  lifecycle {
    prevent_destroy = true
  }
}
