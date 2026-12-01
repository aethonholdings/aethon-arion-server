#!/usr/bin/env bash
# Sets up an Arion calculation node (Ubuntu 24.04, Auto Scaling Group instance): builds the node, reads the fleet's
# server address and key from SSM Parameter Store, and runs one node process per vCPU under pm2.
# Run as root by the launch template's user data. Environment: ARION_REGION, ARION_BRANCH, and
# ARION_NODE_MODE: "run" (default) or "bake" (bake-node-image.sh: install and build only, no key, no processes, then
# record the commits in /opt/arion/image.txt, clean up and power off for imaging).
#
# On a prebuilt image (/opt/arion/image.txt present) the installs are skipped and the code is only rebuilt when the
# branch has moved since the image was made, so a node takes work within about a minute of booting.
set -euo pipefail
exec > >(tee -a /var/log/arion-setup.log) 2>&1
echo "=== Arion node setup $(date -Is)"

REGION="${ARION_REGION:?}"
BRANCH="${ARION_BRANCH:-main}"
MODE="${ARION_NODE_MODE:-run}"
ROOT=/opt/arion
IMAGE="$ROOT/image.txt"
REPOS="core pipeline c1 node"
export DEBIAN_FRONTEND=noninteractive HOME=/root
# shellcheck source=lib/node-code.sh
. "$(dirname "$0")/lib/node-code.sh"
# shellcheck source=lib/aws-cli.sh
. "$(dirname "$0")/lib/aws-cli.sh"
# the repositories belong to the arion user; git refuses to work on them as root otherwise
git config --global --add safe.directory '*' 2>/dev/null || true

if [ -f "$IMAGE" ] && [ "$MODE" = run ]; then
    echo "prebuilt image: $(cat "$IMAGE")"
else
    apt-get update -q
    apt-get install -y -q ca-certificates curl git
    if ! command -v node >/dev/null || ! node --version | grep -q '^v22'; then
        curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
        apt-get install -y -q nodejs
    fi
    arion_install_aws_cli   # AWS's own download, not the Snap store (see lib/aws-cli.sh)
    command -v pm2 >/dev/null || npm install -g pm2@5 --no-audit --no-fund
fi

id arion >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash arion
mkdir -p "$ROOT"
# shellcheck disable=SC2086
CODE="$(arion_sync_repos "$ROOT" "$BRANCH" $REPOS)"
if [ "$CODE" = changed ] || [ ! -f "$ROOT/aethon-arion-node/dist/src/main.js" ]; then
    (cd "$ROOT/aethon-arion-node" && bash ci/link-siblings.sh core pipeline c1 && npm run build)
else
    echo "code unchanged since the image was made: build skipped"
fi

if [ "$MODE" = bake ]; then
    # shellcheck disable=SC2086
    echo "branch=$BRANCH $(arion_commits "$ROOT" $REPOS) baked=$(date -Is)" > "$IMAGE"
    chown -R arion:arion "$ROOT"
    apt-get clean
    rm -rf /root/.npm /home/arion/.npm /root/.cache
    echo "=== Arion node image prepared $(date -Is): $(cat "$IMAGE")"
    # the bake script reads this line from the console output
    echo "ARION BAKE OK $(cat "$IMAGE")" > /dev/console || true
    # a fresh machine id and cloud-init state for every instance started from the image
    cloud-init clean --logs --machine-id || true
    rm -f /var/log/arion-setup.log
    shutdown -h now
    exit 0
fi

# the main instance publishes the key once its server is running: wait for it (up to an hour)
param() { aws ssm get-parameter --region "$REGION" --name "$1" --with-decryption --query Parameter.Value --output text 2>/dev/null || true; }
for _ in $(seq 1 120); do
    KEY="$(param /arion/node-key)"; URL="$(param /arion/server-url)"
    [ -n "$KEY" ] && [ -n "$URL" ] && break
    echo "waiting for /arion/node-key and /arion/server-url"; sleep 30
done
[ -n "$KEY" ] && [ -n "$URL" ] || { echo "no fleet key or server address in Parameter Store"; exit 1; }

# this instance's id: part of every node process's id, so that the Monitor shows which instance a process runs on
TOKEN="$(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 300')"
INSTANCE_ID="$(curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)"

cat > "$ROOT/aethon-arion-node/config/arion.config.node.json" <<JSON
{ "id": "aws-fleet", "host": "unused", "basePath": "arion", "loopInterval": 2000, "verbose": false, "saveStateSpace": false, "maxConsecutiveFailures": 5, "maxRssMb": 1536 }
JSON
cat > "$ROOT/ecosystem.config.js" <<JS
module.exports = { apps: [{
    name: "arion-node",
    script: "$ROOT/aethon-arion-node/dist/src/main.js",
    instances: "max",
    exec_mode: "fork",
    env: { ARION_SERVER_URL: "$URL", ARION_NODE_KEY: "$KEY", ARION_NODE_INSTANCE: "$INSTANCE_ID" },
    max_restarts: 10,
    min_uptime: 60000,
    restart_delay: 10000
}] };
JS
chmod 600 "$ROOT/ecosystem.config.js"
chown -R arion:arion "$ROOT"

sudo -u arion -H pm2 start "$ROOT/ecosystem.config.js"
sudo -u arion -H pm2 save
env PATH="$PATH" pm2 startup systemd -u arion --hp /home/arion

# instance health (step 2.6): an instance whose node processes keep restarting is marked unhealthy and replaced
mkdir -p /etc/arion
printf 'ARION_REGION=%s\nINSTANCE_ID=%s\n' "$REGION" "$INSTANCE_ID" > /etc/arion/node-health.env
install -m 755 "$(dirname "$0")/node-health.sh" /usr/local/bin/arion-node-health
echo "*/5 * * * * root /usr/local/bin/arion-node-health >> /var/log/arion-node-health.log 2>&1" > /etc/cron.d/arion-node-health

# mark the instance ready, so that the analyst's Monitor page shows it as running rather than building
aws ec2 create-tags --region "$REGION" --resources "$INSTANCE_ID" --tags Key=arion:node-ready,Value=true ||
    echo "could not tag the instance ready (the Monitor page will show it as building)"
echo "=== Arion node setup complete $(date -Is): $(nproc) node processes"
