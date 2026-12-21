#!/bin/sh
# Install the sandbox toolset on a Debian 13 x86-64 image build host.
# Keep the versions and steps equal to Dockerfile.containers.runtime-free: the EC2 VM and the
# Cloudflare container run the same runtime. toolset.test.mjs checks that the versions match.
set -eu

NODE_VERSION="24.24.0"
BUN_VERSION="1.4.4"
PNPM_VERSION="12.14.0"
GLAB_VERSION="1.124.0"
GH_VERSION="2.103.3"
GH_STACK_VERSION="0.3.0"
GLAB_SHA256="b27a358de7306ea4b10d971c9b1371cc832c30eb46eeeaf1dc4f8a6f203afd3b"
GH_SHA256="4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d"
NODE_SHA256="e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"
BUN_SHA256="bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c"
PNPM_SHA256="ea206e35474bf87be9564a85ca70ed1c8ebdc45da55aafb0a3bf09d1ba69b179"
GH_STACK_SHA256="957e822cfa7e435cd84a297cd96c419b58e51e3ac58be249762c24bd9e45099b"

test "$(id -u)" = 0
test "$(dpkg --print-architecture)" = amd64
. /etc/os-release
test "$VERSION_ID" = 13
export DEBIAN_FRONTEND=noninteractive

# The stack exposes no SSH port. Stop and purge the cloud image's SSH server before APT can
# upgrade it, because its post-install script generates host private keys on the builder volume.
systemctl disable --now ssh.service ssh.socket 2>/dev/null || true
apt-get purge -y openssh-server openssh-sftp-server
rm -f /etc/ssh/ssh_host_*

apt-get update
apt-get install -y --no-install-recommends \
	ca-certificates \
	curl \
	git \
	git-lfs \
	jq \
	libatomic1 \
	locales \
	openssh-client \
	procps \
	ripgrep \
	unzip \
	wget \
	xz-utils \
	dnsmasq-base \
	nftables
git lfs install --system --skip-repo
sed -i -e 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen
locale-gen
update-locale LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads/glab_${GLAB_VERSION}_linux_amd64.deb" -o "$work/glab.deb"
echo "${GLAB_SHA256}  $work/glab.deb" | sha256sum -c -
dpkg -i "$work/glab.deb"

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" -o "$work/gh.tar.gz"
echo "${GH_SHA256}  $work/gh.tar.gz" | sha256sum -c -
tar -xzf "$work/gh.tar.gz" -C "$work"
install -m 0755 "$work/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://github.com/github/gh-stack/releases/download/v${GH_STACK_VERSION}/linux-amd64" -o "$work/gh-stack"
echo "${GH_STACK_SHA256}  $work/gh-stack" | sha256sum -c -
install -D -m 0755 "$work/gh-stack" /usr/local/lib/gh-extensions/gh-stack/gh-stack

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" -o "$work/node.tar.xz"
echo "${NODE_SHA256}  $work/node.tar.xz" | sha256sum -c -
tar -xJf "$work/node.tar.xz" -C /usr/local --strip-components=1

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" -o "$work/bun.zip"
echo "${BUN_SHA256}  $work/bun.zip" | sha256sum -c -
unzip -o "$work/bun.zip" -d "$work/bun"
install -m 0755 "$work/bun/bun-linux-x64/bun" /usr/local/bin/bun

curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.3 \
	--retry 5 --retry-delay 2 --retry-connrefused --retry-max-time 60 --max-time 120 --connect-timeout 30 \
	"https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz" -o "$work/pnpm.tgz"
echo "${PNPM_SHA256}  $work/pnpm.tgz" | sha256sum -c -
npm install -g --offline --ignore-scripts "$work/pnpm.tgz"

# The image is immutable: updates arrive with a new image, not on running sandboxes.
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer 2>/dev/null || true
apt-get purge -y unattended-upgrades 2>/dev/null || true
apt-get clean
rm -rf /var/lib/apt/lists/*

# Fail the bake unless the SSH server is absent and every tool runs at its pinned version.
for package in openssh-server openssh-sftp-server; do
	if dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q '^install ok installed$'; then
		echo "$package must not be installed in the image" >&2
		exit 1
	fi
done
if [ -x /usr/sbin/sshd ] || ls /etc/ssh/ssh_host_* >/dev/null 2>&1; then
	echo 'sshd or SSH host keys must not remain in the image' >&2
	exit 1
fi
test "$(node --version)" = "v${NODE_VERSION}"
test "$(bun --version)" = "${BUN_VERSION}"
test "$(pnpm --version)" = "${PNPM_VERSION}"
gh --version | grep -q "^gh version ${GH_VERSION} "
glab --version | grep -q "^glab ${GLAB_VERSION} "
for program in curl dnsmasq git git-lfs jq nft openssl rg unzip wget; do
	command -v "$program" >/dev/null
done
