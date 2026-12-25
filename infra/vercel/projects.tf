# Every Vercel project of Kilo-Org/cloud, declared in full from its live settings.
# Env vars stay owned by config/env/*.yaml + reconcile-env-vars.yml: without an `environment`
# argument the provider neither reads, reports, nor removes them.
# README.md ("Vercel root") lists the settings that this public repository leaves out.
# Every project ignores the same access settings, whether or not a live value exists.

locals {
  vercel_project_ids = {
    kilocode_app                      = "prj_AAnAlIuYPrpU0aDbT1kdm0ymL7hR"
    kilocode_ai_gateway               = "prj_cFtsRYRBCm4qa8D35LC2j183FohC"
    kilocode_ai_gateway_secure_proxy  = "prj_7DqM6zcZkUdAwNXLciEtmQBBYjVd"
    kilocode_landing                  = "prj_Z7Vq949IRB5i3VG2moWvHC76yTff"
    community_contributions_dashboard = "prj_j1M0yZxZAzrUrEH7cCK89ifvHmrm"
  }

  # Other resources take the ID from the project resource, so a rebuild creates the project first.
  vercel_projects = {
    kilocode_app                      = vercel_project.kilocode_app.id
    kilocode_ai_gateway               = vercel_project.kilocode_ai_gateway.id
    kilocode_ai_gateway_secure_proxy  = vercel_project.kilocode_ai_gateway_secure_proxy.id
    kilocode_landing                  = vercel_project.kilocode_landing.id
    community_contributions_dashboard = vercel_project.community_contributions_dashboard.id
  }
}

import {
  to = vercel_project.kilocode_app
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_app}"
}

resource "vercel_project" "kilocode_app" {
  name           = "kilocode-app"
  team_id        = var.vercel_team_id
  framework      = "nextjs"
  node_version   = "24.x"
  root_directory = "apps/web"

  auto_assign_custom_domains                        = true
  automatically_expose_system_environment_variables = true
  build_machine_type                                = "turbo"
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  enable_affected_projects_deployments              = false
  git_fork_protection                               = true
  git_lfs                                           = true
  on_demand_concurrent_builds                       = true
  preview_deployments_disabled                      = false
  prioritise_production_builds                      = true
  protected_sourcemaps                              = true

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments = true
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  resource_config = {
    fluid                     = true
    function_default_cpu_type = "performance"
    function_default_regions  = ["fra1"]
    function_default_timeout  = 600
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      options_allowlist,
      passport,
      password_protection,
      trusted_ips,
      trusted_sources,
      vercel_authentication,
      # The live maximum age is 1 hour, which the provider reads but does not accept as a value.
      skew_protection,
    ]
  }
}

import {
  to = vercel_project.kilocode_ai_gateway
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_ai_gateway}"
}

resource "vercel_project" "kilocode_ai_gateway" {
  name           = "kilocode-ai-gateway"
  team_id        = var.vercel_team_id
  framework      = "nextjs"
  node_version   = "24.x"
  root_directory = "apps/ai-gateway"

  auto_assign_custom_domains                        = true
  automatically_expose_system_environment_variables = true
  build_machine_type                                = "turbo"
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  enable_affected_projects_deployments              = false
  git_fork_protection                               = true
  git_lfs                                           = false
  on_demand_concurrent_builds                       = true
  preview_deployments_disabled                      = false
  prioritise_production_builds                      = true
  protected_sourcemaps                              = true
  skew_protection                                   = "1 day"

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments = true
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  resource_config = {
    fluid                     = true
    function_default_cpu_type = "performance"
    function_default_regions  = ["fra1", "sfo1"]
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      options_allowlist,
      passport,
      password_protection,
      trusted_ips,
      trusted_sources,
      vercel_authentication,
    ]
  }
}

import {
  to = vercel_project.kilocode_ai_gateway_secure_proxy
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_ai_gateway_secure_proxy}"
}

resource "vercel_project" "kilocode_ai_gateway_secure_proxy" {
  name           = "kilocode-ai-gateway-secure-proxy"
  team_id        = var.vercel_team_id
  framework      = "nextjs"
  node_version   = "24.x"
  root_directory = "apps/ai-gateway-secure-proxy"

  auto_assign_custom_domains                        = true
  automatically_expose_system_environment_variables = true
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  enable_affected_projects_deployments              = false
  git_fork_protection                               = true
  git_lfs                                           = false
  on_demand_concurrent_builds                       = true
  preview_deployments_disabled                      = false
  prioritise_production_builds                      = true
  protected_sourcemaps                              = true
  skew_protection                                   = "1 day"

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments = true
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  resource_config = {
    fluid                     = true
    function_default_cpu_type = "performance"
    # Project default only. Deployments run in sfo1: `regions` in
    # apps/ai-gateway-secure-proxy/vercel.json overrides this value.
    function_default_regions = ["iad1"]
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      options_allowlist,
      passport,
      password_protection,
      trusted_ips,
      trusted_sources,
      vercel_authentication,
    ]
  }
}

import {
  to = vercel_project.kilocode_landing
  id = "${var.vercel_team_id}/${local.vercel_project_ids.kilocode_landing}"
}

resource "vercel_project" "kilocode_landing" {
  name         = "kilocode-landing"
  team_id      = var.vercel_team_id
  framework    = "nextjs"
  node_version = "22.x"

  auto_assign_custom_domains                        = false
  automatically_expose_system_environment_variables = true
  build_machine_type                                = "enhanced"
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  git_fork_protection                               = true
  git_lfs                                           = true
  on_demand_concurrent_builds                       = true
  preview_deployments_disabled                      = false
  prioritise_production_builds                      = true
  protected_sourcemaps                              = true
  skew_protection                                   = "12 hours"

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments = true
  }

  git_repository = {
    type              = "github"
    repo              = "Kilo-Org/kilocode-landing"
    production_branch = "main"
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  resource_config = {
    fluid                    = true
    function_default_regions = ["iad1"]
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      options_allowlist,
      passport,
      password_protection,
      trusted_ips,
      trusted_sources,
      vercel_authentication,
    ]
  }
}

import {
  to = vercel_project.community_contributions_dashboard
  id = "${var.vercel_team_id}/${local.vercel_project_ids.community_contributions_dashboard}"
}

resource "vercel_project" "community_contributions_dashboard" {
  name         = "community-contributions-dashboard"
  team_id      = var.vercel_team_id
  framework    = "nextjs"
  node_version = "26.x"

  auto_assign_custom_domains                        = true
  automatically_expose_system_environment_variables = true
  customer_success_code_visibility                  = false
  directory_listing                                 = false
  git_fork_protection                               = true
  git_lfs                                           = false
  on_demand_concurrent_builds                       = true
  preview_deployments_disabled                      = false
  prioritise_production_builds                      = true
  protected_sourcemaps                              = true
  skew_protection                                   = "1 day"

  git_comments = {
    on_commit       = false
    on_pull_request = true
  }

  git_provider_options = {
    create_deployments         = false
    repository_dispatch_events = false
  }

  oidc_token_config = {
    issuer_mode = "team"
  }

  resource_config = {
    fluid                    = true
    function_default_regions = ["fra1"]
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes = [
      options_allowlist,
      passport,
      password_protection,
      trusted_ips,
      trusted_sources,
      vercel_authentication,
    ]
  }
}
