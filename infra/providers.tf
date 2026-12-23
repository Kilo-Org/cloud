# Cloudflare provider authenticates via CLOUDFLARE_API_TOKEN (minted by STS in CI).
provider "cloudflare" {}

# Vercel provider authenticates via VERCEL_API_TOKEN (exchanged via GitHub OIDC in CI).
provider "vercel" {
  team = var.vercel_team_id
}
