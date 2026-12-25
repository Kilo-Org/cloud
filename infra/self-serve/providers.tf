# Cloudflare provider authenticates via CLOUDFLARE_API_TOKEN.
# Pull-request checks use a mocked provider (see self_serve.tftest.hcl).
provider "cloudflare" {}
