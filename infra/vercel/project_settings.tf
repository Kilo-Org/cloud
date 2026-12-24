# Project settings that the provider manages outside `vercel_project`.

import {
  for_each = local.vercel_project_ids
  to       = vercel_project_crons.all[each.key]
  id       = "${var.vercel_team_id}/${each.value}"
}

resource "vercel_project_crons" "all" {
  for_each   = local.vercel_projects
  project_id = each.value
  enabled    = true

  lifecycle {
    prevent_destroy = true
  }
}

import {
  for_each = local.vercel_project_ids
  to       = vercel_project_deployment_retention.all[each.key]
  id       = "${var.vercel_team_id}/${each.value}"
}

resource "vercel_project_deployment_retention" "all" {
  for_each              = local.vercel_projects
  project_id            = each.value
  expiration_preview    = "6m"
  expiration_production = "1y"
  expiration_canceled   = "1m"
  expiration_errored    = "3m"

  lifecycle {
    prevent_destroy = true
  }
}

locals {
  rolling_release_projects = toset(["kilocode_app", "kilocode_ai_gateway"])
}

import {
  for_each = local.rolling_release_projects
  to       = vercel_project_rolling_release.all[each.key]
  id       = "${var.vercel_team_id}/${local.vercel_project_ids[each.key]}"
}

resource "vercel_project_rolling_release" "all" {
  for_each         = local.rolling_release_projects
  project_id       = local.vercel_projects[each.key]
  advancement_type = "automatic"
  stages = [
    { target_percentage = 10, duration = 5 },
    { target_percentage = 100 },
  ]

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = vercel_project_web_analytics.kilocode_app
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_app}"
}

resource "vercel_project_web_analytics" "kilocode_app" {
  project_id = vercel_project.kilocode_app.id

  lifecycle {
    prevent_destroy = true
  }
}

import {
  to = vercel_project_speed_insights.kilocode_app
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_app}"
}

resource "vercel_project_speed_insights" "kilocode_app" {
  project_id = vercel_project.kilocode_app.id

  lifecycle {
    prevent_destroy = true
  }
}
