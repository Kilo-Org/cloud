# GitHub repository governance and branch rulesets for Kilo-Org core IaC repos.
# Non-secret GitHub Actions variables remain sole-owned by `config/env/github.yaml`.

locals {
  repositories = toset([
    "cloud",
    "bouncer",
    "byok_lambda",
    "kilo-workflow",
  ])

  rulesets = {
    cloud_main_reviews = {
      repository = "cloud"
      ruleset_id = "12440134"
      name       = "main-reviews"
    }
    cloud_main_tests = {
      repository = "cloud"
      ruleset_id = "12440145"
      name       = "main-tests"
    }
    bouncer_main_review_and_ci = {
      repository = "bouncer"
      ruleset_id = "28772181"
      name       = "main-review-and-ci"
    }
  }
}

import {
  for_each = local.repositories
  to       = github_repository.core[each.key]
  id       = each.key
}

resource "github_repository" "core" {
  for_each = local.repositories
  name     = each.key

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}

import {
  for_each = local.rulesets
  to       = github_repository_ruleset.core[each.key]
  id       = "${each.value.repository}:${each.value.ruleset_id}"
}

resource "github_repository_ruleset" "core" {
  for_each    = local.rulesets
  repository  = each.value.repository
  name        = each.value.name
  target      = "branch"
  enforcement = "active"

  rules {}

  lifecycle {
    prevent_destroy = true
    ignore_changes  = all
  }
}
