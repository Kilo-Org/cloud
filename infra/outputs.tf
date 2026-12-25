output "pages_auth_database_id" {
  description = "Cloudflare D1 database ID for pages-auth."
  value       = cloudflare_d1_database.pages_auth.id
}

output "pages_usage_database_id" {
  description = "Cloudflare D1 database ID for pages-usage."
  value       = cloudflare_d1_database.pages_usage.id
}

output "pages_auth_enam_database_id" {
  description = "Cloudflare D1 database ID for pages-auth-enam."
  value       = cloudflare_d1_database.pages_auth_enam.id
}

output "pages_usage_enam_database_id" {
  description = "Cloudflare D1 database ID for pages-usage-enam."
  value       = cloudflare_d1_database.pages_usage_enam.id
}

output "pages_dev_auth_database_id" {
  description = "Cloudflare D1 database ID for pages-dev-auth."
  value       = cloudflare_d1_database.pages_dev_auth.id
}

output "pages_dev_usage_database_id" {
  description = "Cloudflare D1 database ID for pages-dev-usage."
  value       = cloudflare_d1_database.pages_dev_usage.id
}

output "pages_assets_bucket_name" {
  description = "Cloudflare R2 bucket name for pages-assets."
  value       = cloudflare_r2_bucket.pages_assets.name
}
