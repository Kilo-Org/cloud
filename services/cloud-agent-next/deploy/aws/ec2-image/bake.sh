#!/bin/sh
# Bake one Kilo EC2 image layer in a maintainer AWS account.
#
#   bake.sh base <debian-13-amd64-ami>
#       Debian plus the sandbox toolset (toolset.sh).
#   bake.sh release <base-ami> <bundle.tar.gz>
#       The base image plus a release bundle from build-bundle.mjs, with the runtime releases.
#
# Environment: AWS_PROFILE and AWS_REGION select the account. KILO_BAKE_SUBNET_ID is a subnet
# with internet access for the builder, and KILO_BAKE_SECURITY_GROUP_ID a security group in its VPC
# with no inbound rules. KILO_BAKE_BUCKET is a private bucket for the bundle.
# KILO_BAKE_INSTANCE_PROFILE is required for the release layer: an instance profile whose role
# can read s3://$KILO_BAKE_BUCKET/ec2-image/*. The builder reads the bundle with that role, so no
# credential-bearing URL enters the image volume.
# The builder powers off only after every step and check passed, so a stopped builder is the
# success signal; a builder that is still running at the deadline is a failed bake.
# The builder, its volume, the image and its snapshot carry the tag kilo:purpose=image-bake, so an
# IAM policy can limit a bake role to them. The builder and its volume also carry
# kilo:bake-run=$KILO_BAKE_RUN_TAG (default: a local value), so a CI job can find and terminate a
# builder that this script could not clean up. The last line of a successful bake is "Image <ami-id>".
set -eu

here=$(cd "$(dirname "$0")" && pwd)
. "$here/image-tags.env"
layer=${1:?layer}
source_ami=${2:?source AMI}
: "${KILO_BAKE_SUBNET_ID:?}"
: "${KILO_BAKE_SECURITY_GROUP_ID:?Set KILO_BAKE_SECURITY_GROUP_ID to a security group with no inbound rules}"
if [ "$layer" = "$KILO_IMAGE_TAG_LAYER_RELEASE" ]; then
	: "${KILO_BAKE_INSTANCE_PROFILE:?Set KILO_BAKE_INSTANCE_PROFILE to an instance profile that can read the release bundle}"
fi
region=${AWS_REGION:?}
run_tag=${KILO_BAKE_RUN_TAG:-local-$(date +%s)-$$}
case "$run_tag" in
*[!A-Za-z0-9._-]* | '')
	echo 'KILO_BAKE_RUN_TAG may contain only letters, digits, ".", "_" and "-".' >&2
	exit 2
	;;
esac
# The EC2 client token "kilo-bake-<run>-<layer>" must stay within 64 characters.
if [ "${#run_tag}" -gt 40 ]; then
	echo 'KILO_BAKE_RUN_TAG must be at most 40 characters.' >&2
	exit 2
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# dash skips the EXIT trap on a signal; a cancelled CI job sends one.
trap 'exit 1' INT TERM HUP
aws() { command aws --region "$region" --output text "$@"; }

default_encryption=$(aws ec2 get-ebs-encryption-by-default --query EbsEncryptionByDefault)
case "$default_encryption" in
True|true)
	echo 'Bake failed: EBS encryption by default is enabled in this account and Region. The image would be encrypted and cannot be made public. Disable EBS encryption by default, then run the bake again.' >&2
	exit 1
	;;
esac

{
	printf '#!/bin/sh\nset -eu\nexec >/dev/console 2>&1\n'
	printf 'trap '\''echo KILO-BAKE-FAILED'\'' EXIT\n'
	case "$layer" in
	"$KILO_IMAGE_TAG_LAYER_BASE")
		sha=$(shasum -a 256 "$here/toolset.sh" | cut -d' ' -f1)
		# Keep the toolset cleanup trap inside the subshell.
		printf '(\n'
		sed '1d' "$here/toolset.sh"
		printf ')\n'
		;;
	"$KILO_IMAGE_TAG_LAYER_RELEASE")
		bundle=${3:?bundle}
		: "${KILO_BAKE_BUCKET:?}"
		sha=$(shasum -a 256 "$bundle" | cut -d' ' -f1)
		key="ec2-image/$sha.tar.gz"
		aws s3 cp --quiet "$bundle" "s3://$KILO_BAKE_BUCKET/$key"
		printf 'bundle=$(mktemp)\n'
		printf 'token=$(curl -fsS --max-time 30 -X PUT -H '\''X-aws-ec2-metadata-token-ttl-seconds: 21600'\'' http://169.254.169.254/latest/api/token)\n'
		printf 'role=$(curl -fsS --max-time 30 -H "X-aws-ec2-metadata-token: $token" http://169.254.169.254/latest/meta-data/iam/security-credentials/)\n'
		printf 'creds=$(curl -fsS --max-time 30 -H "X-aws-ec2-metadata-token: $token" "http://169.254.169.254/latest/meta-data/iam/security-credentials/$role")\n'
		printf 'access=$(printf '\''%%s'\'' "$creds" | jq -r .AccessKeyId)\n'
		printf 'secret=$(printf '\''%%s'\'' "$creds" | jq -r .SecretAccessKey)\n'
		printf 'session=$(printf '\''%%s'\'' "$creds" | jq -r .Token)\n'
		printf 'curl -fsS --max-time 600 --aws-sigv4 "aws:amz:%s:s3" --user "$access:$secret" -H "x-amz-security-token: $session" -o "$bundle" '\''https://%s.s3.%s.amazonaws.com/%s'\''\n' "$region" "$KILO_BAKE_BUCKET" "$region" "$key"
		printf 'echo '\''%s  '\''"$bundle" | sha256sum -c -\n' "$sha"
		printf 'unpack=$(mktemp -d)\ntar -xzf "$bundle" -C "$unpack" ./install ./release-files.manifest ./systemd-units.manifest\n'
		printf 'sh "$unpack/install" "$bundle"\n'
		printf 'while read -r file source mode dest; do\n'
		printf '  case "$file" in\n'
		printf '    "" | "#"*) continue ;;\n'
		printf '    *) ;;\n'
		printf '  esac\n'
		printf '  if [ "$mode" = - ] && [ "$dest" = - ]; then\n'
		printf '    continue\n'
		printf '  fi\n'
		printf '  test -f "$dest"\n'
		printf '  case "$source:$file" in\n'
		printf '    built:*.mjs) node --check "$dest" ;;\n'
		printf '    *) ;;\n'
		printf '  esac\n'
		printf 'done < "$unpack/release-files.manifest"\n'
		printf 'node -e '\''import("/opt/kilo/aws/launch-document.mjs").then(m => { if (typeof m.startLaunchFromProxy !== "function") process.exit(1) })'\''\n'
		printf 'enabled_units=""\n'
		printf 'while read -r unit mode; do\n'
		printf '  case "$unit" in\n'
		printf '    "" | "#"*) continue ;;\n'
		printf '    *) ;;\n'
		printf '  esac\n'
		printf '  case "$mode" in\n'
		printf '    enable) enabled_units="$enabled_units $unit" ;;\n'
		printf '    install-only) ;;\n'
		printf '    *) echo "Invalid systemd unit mode for $unit: $mode" >&2; exit 1 ;;\n'
		printf '  esac\n'
		printf '  test -f "/etc/systemd/system/$unit"\n'
		printf 'done < "$unpack/systemd-units.manifest"\n'
		printf 'test -n "$enabled_units"\n'
		printf 'for unit in $enabled_units; do systemctl is-enabled "$unit"; done\n'
		printf 'test -f /etc/sysctl.d/90-kilo-proxy.conf\n'
		printf "grep -qxF 'net.ipv4.ip_unprivileged_port_start = 1024' /etc/sysctl.d/90-kilo-proxy.conf\n"
		printf 'test -f /etc/cloud/cloud-init.disabled\n'
		printf 'test ! -e /etc/netplan/50-cloud-init.yaml\n'
		printf 'test -f /etc/netplan/90-kilo.yaml\n'
		;;
	*)
		echo "Unknown layer: $layer" >&2
		exit 2
		;;
	esac
} >"$work/script"
cat <<'EOF' >>"$work/script"
amz='X-Amz-'
if grep -R -I -F -q -e "${amz}Signature=" -e "${amz}Credential=" /var/lib/cloud /var/log /root /home 2>/dev/null; then
	echo 'Credential-bearing data remains on the image volume' >&2
	exit 1
fi
if ls /etc/ssh/ssh_host_* >/dev/null 2>&1; then
	echo 'SSH host keys remain on the image volume' >&2
	exit 1
fi
if [ -x /usr/sbin/sshd ]; then
	echo 'SSH server remains installed on the image volume' >&2
	exit 1
fi
sshkey='BEGIN OPENSSH'' PRIVATE KEY'
rsakey='BEGIN RSA'' PRIVATE KEY'
eckey='BEGIN EC'' PRIVATE KEY'
if grep -R -I -q -e "$sshkey" -e "$rsakey" -e "$eckey" /etc/ssh /root /home /var/lib/cloud 2>/dev/null; then
	echo 'SSH private key material remains on the image volume' >&2
	exit 1
fi
cloud-init clean --logs --machine-id
trap - EXIT
echo KILO-BAKE-OK
systemctl poweroff
EOF
{
	printf '#cloud-config\n'
	printf 'ssh_deletekeys: true\n'
	printf 'ssh_genkeytypes: []\n'
	printf 'write_files:\n'
	printf '  - path: /run/kilo-bake.sh\n'
	printf '    owner: root:root\n'
	printf "    permissions: '0600'\n"
	printf '    content: |\n'
	expand -t 4 "$work/script" | sed 's/^/      /'
	printf 'runcmd:\n'
	# The builder can read the script even when /run disallows direct execution.
	printf '  - [/bin/sh, /run/kilo-bake.sh]\n'
} >"$work/user-data"
test "$(wc -c <"$work/user-data")" -lt 16000
if grep -Eq 'X-Amz-(Signature|Credential)=|AWSAccessKeyId=' "$work/user-data"; then
	echo 'Bake failed: user data contains credential-bearing data.' >&2
	exit 1
fi

tag="Key=$KILO_IMAGE_TAG_PURPOSE,Value=$KILO_IMAGE_TAG_PURPOSE_VALUE"
run="Key=$KILO_IMAGE_TAG_BAKE_RUN,Value=$run_tag"
set -- --image-id "$source_ami" --instance-type m7i.large \
	--client-token "kilo-bake-$run_tag-$layer" \
	--network-interfaces "DeviceIndex=0,SubnetId=$KILO_BAKE_SUBNET_ID,Groups=$KILO_BAKE_SECURITY_GROUP_ID,AssociatePublicIpAddress=true" \
	--metadata-options HttpTokens=required,HttpEndpoint=enabled \
	--block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=16,VolumeType=gp3}' \
	--user-data "file://$work/user-data" \
	--tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=kilo-image-bake-$layer},{$tag},{$run}]" \
	"ResourceType=volume,Tags=[{$tag},{$run}]" \
	--query 'Instances[0].InstanceId'
if [ "$layer" = "$KILO_IMAGE_TAG_LAYER_RELEASE" ]; then
	set -- "$@" --iam-instance-profile "Name=$KILO_BAKE_INSTANCE_PROFILE"
fi
builder=$(aws ec2 run-instances "$@")
echo "Builder $builder"
cleanup() {
	for attempt in 1 2 3; do
		aws ec2 terminate-instances --instance-ids "$builder" >/dev/null && return 0
		[ "$attempt" -lt 3 ] && sleep 2
	done
	echo "Warning: could not terminate builder $builder. Terminate it by hand." >&2
}
trap 'cleanup; rm -rf "$work"' EXIT

# Tolerates a short run of describe failures (a new instance is missing from describe-instances for
# a few seconds), but not a persistent one such as a missing permission.
describe_failed() {
	failures=$((failures + 1))
	if [ "$failures" -ge 8 ]; then
		echo "Bake failed: $1 failed $failures times in a row." >&2
		exit 1
	fi
}
failures=0
deadline=$(($(date +%s) + 1800))
while :; do
	if status=$(aws ec2 describe-instances --instance-ids "$builder" \
		--query 'Reservations[0].Instances[0].[State.Name,StateReason.Code]'); then
		failures=0
		set -- $status
	else
		describe_failed describe-instances
		set -- pending
	fi
	case "$1" in
	stopped)
		test "${2:-}" = Client.InstanceInitiatedShutdown || {
			echo "Builder stopped for another reason: ${2:-unknown}" >&2
			exit 1
		}
		break
		;;
	shutting-down | terminated)
		echo "Bake failed: the builder is $1 (${2:-unknown})." >&2
		exit 1
		;;
	esac
	if [ "$(date +%s)" -ge "$deadline" ]; then
		echo 'Bake failed: the builder did not power off. Console tail:' >&2
		aws ec2 get-console-output --latest --instance-id "$builder" --query Output |
			grep -a -E 'KILO-BAKE|error|failed' | tail -20 >&2 || true
		exit 1
	fi
	sleep 15
done

image_tags="{Key=$KILO_IMAGE_TAG_LAYER,Value=$layer},{$tag}"
case "$layer" in
"$KILO_IMAGE_TAG_LAYER_BASE") image_tags="$image_tags,{Key=$KILO_IMAGE_TAG_TOOLSET_SHA256,Value=$sha}" ;;
"$KILO_IMAGE_TAG_LAYER_RELEASE") image_tags="$image_tags,{$run},{Key=$KILO_IMAGE_TAG_BUNDLE_SHA256,Value=$sha}" ;;
esac
image=$(aws ec2 create-image --instance-id "$builder" \
	--name "kilo-sandbox-$layer-$(date -u +%Y%m%dT%H%M%SZ)" \
	--tag-specifications "ResourceType=image,Tags=[$image_tags]" \
	"ResourceType=snapshot,Tags=[{Key=$KILO_IMAGE_TAG_LAYER,Value=$layer},{$tag}]" \
	--query ImageId)
# The first snapshot of a new volume can outlast the 10-minute `aws ec2 wait image-available`.
failures=0
deadline=$(($(date +%s) + 1200))
while :; do
	if state=$(aws ec2 describe-images --image-ids "$image" --query 'Images[0].State'); then
		failures=0
	else
		describe_failed describe-images
		state=pending
	fi
	case $state in
	available) break ;;
	failed | invalid | error | deregistered)
		echo "Bake failed: image $image is $state." >&2
		exit 1
		;;
	esac
	if [ "$(date +%s)" -ge "$deadline" ]; then
		echo "Bake failed: image $image is still $state after 20 minutes." >&2
		exit 1
	fi
	sleep 15
done
encrypted=$(aws ec2 describe-images --image-ids "$image" \
	--query 'Images[0].BlockDeviceMappings[?Ebs.Encrypted==`true`].DeviceName')
if [ -n "$encrypted" ] && [ "$encrypted" != None ]; then
	echo "Bake failed: image $image has encrypted EBS mappings ($encrypted) and cannot be made public." >&2
	exit 1
fi
echo "Image $image"
