#!/usr/bin/env bash
# Makes a prebuilt Arion node image (node plan step 4.3), so that a new node takes work within about a minute instead
# of installing and building for about two.
#
# Run from a machine with the AWS CLI and administrator credentials for the account (or AWS CloudShell):
#   bash deploy/aws/bake-node-image.sh [--apply]
#
# 1. Launches a builder instance (on-demand, from plain Ubuntu, with the fleet's launch template, so the same network,
#    role and disk) whose user data runs node-setup.sh in "bake" mode: install, clone and build only. The builder never
#    reads the fleet's key and starts no node process, so the image holds no secret.
# 2. Waits for it to power itself off, checks its console for "ARION BAKE OK", and images it, tagged with the commits.
# 3. Terminates the builder and deletes all but the newest KEEP images (and their snapshots).
# 4. With --apply, points the stack's NodeImage parameter at the new image (a CloudFormation update; only nodes
#    launched afterwards use it). Without it, prints the command.
#
# Environment: ARION_REGION (eu-west-2), ARION_STACK (arion), ARION_GROUP (arion-nodes), ARION_BUILDER_TYPE
# (c7g.xlarge), KEEP (2). Rebake after deploying changes to the node, core, pipeline or c1 code: until then new nodes
# still work, but rebuild the changed code at boot.
set -euo pipefail

REGION="${ARION_REGION:-eu-west-2}"
STACK="${ARION_STACK:-arion}"
GROUP="${ARION_GROUP:-arion-nodes}"
TYPE="${ARION_BUILDER_TYPE:-c7g.xlarge}"
KEEP="${KEEP:-2}"
APPLY=0
[ "${1:-}" = "--apply" ] && APPLY=1
aws_() { aws --region "$REGION" "$@"; }

BRANCH="$(aws_ cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Parameters[?ParameterKey=='Branch'].ParameterValue" --output text)"
LT="$(aws_ autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$GROUP" \
    --query 'AutoScalingGroups[0].MixedInstancesPolicy.LaunchTemplate.LaunchTemplateSpecification.LaunchTemplateId' --output text)"
SUBNET="$(aws_ autoscaling describe-auto-scaling-groups --auto-scaling-group-names "$GROUP" --query 'AutoScalingGroups[0].VPCZoneIdentifier' --output text | cut -d, -f1)"
BASE="$(aws_ ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/arm64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)"
echo "Baking branch $BRANCH from $BASE with launch template $LT in $SUBNET"

USERDATA="$(mktemp)"
trap 'rm -f "$USERDATA"' EXIT
cat > "$USERDATA" <<EOF
#!/bin/bash
export ARION_REGION=$REGION ARION_BRANCH=$BRANCH ARION_NODE_MODE=bake
apt-get update -q && apt-get install -y -q git
git clone -q --depth 1 --branch "$BRANCH" https://github.com/aethonholdings/aethon-arion-server.git /opt/arion-deploy
bash /opt/arion-deploy/deploy/aws/node-setup.sh || { echo "ARION BAKE FAILED" > /dev/console; shutdown -h now; }
EOF

BUILDER="$(aws_ ec2 run-instances --launch-template "LaunchTemplateId=$LT" --image-id "$BASE" --instance-type "$TYPE" \
    --subnet-id "$SUBNET" --user-data "file://$USERDATA" --count 1 \
    --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=arion-node-builder}]' \
    --query 'Instances[0].InstanceId' --output text)"
echo "Builder $BUILDER launched; waiting for it to build and power off (about 3 minutes)"
cleanup() { aws_ ec2 terminate-instances --instance-ids "$BUILDER" >/dev/null 2>&1 || true; }
trap 'rm -f "$USERDATA"; cleanup' EXIT

for _ in $(seq 1 60); do
    STATE="$(aws_ ec2 describe-instances --instance-ids "$BUILDER" --query 'Reservations[0].Instances[0].State.Name' --output text)"
    [ "$STATE" = stopped ] && break
    sleep 15
done
[ "$STATE" = stopped ] || { echo "The builder did not finish within 15 minutes (state $STATE)"; exit 1; }

CONSOLE="$(aws_ ec2 get-console-output --instance-id "$BUILDER" --latest --output text --query Output 2>/dev/null || true)"
RECORD="$(printf '%s\n' "$CONSOLE" | grep -o 'ARION BAKE OK .*' | tail -1 | sed 's/^ARION BAKE OK //' | tr -d '\r' || true)"
if [ -z "$RECORD" ]; then
    if [[ "$CONSOLE" == *"ARION BAKE FAILED"* ]]; then
        echo "The build failed on the builder (see its console output: aws ec2 get-console-output --instance-id $BUILDER); no image made"
    else
        echo "The builder powered off without confirming the build (no 'ARION BAKE OK' on its console); no image made"
    fi
    exit 1
fi
echo "Built: $RECORD"
NODE_COMMIT="$(printf '%s' "$RECORD" | grep -o 'node=[0-9a-f]*' | cut -d= -f2 || true)"

NAME="arion-node-$(date -u +%Y%m%d-%H%M)-${NODE_COMMIT:-unknown}"
IMAGE="$(aws_ ec2 create-image --instance-id "$BUILDER" --name "$NAME" --description "Arion node: $RECORD" \
    --tag-specifications "ResourceType=image,Tags=[{Key=arion:node-image,Value=true},{Key=Name,Value=$NAME}]" \
    "ResourceType=snapshot,Tags=[{Key=arion:node-image,Value=true},{Key=Name,Value=$NAME}]" \
    --query ImageId --output text)"
echo "Image $IMAGE ($NAME) being created"
aws_ ec2 wait image-available --image-ids "$IMAGE"
echo "Image $IMAGE available"
cleanup

# keep the newest KEEP images; deregister the others and delete their snapshots
mapfile -t OLD < <(aws_ ec2 describe-images --owners self --filters Name=tag:arion:node-image,Values=true \
    --query 'sort_by(Images,&CreationDate)[].ImageId' --output text | tr '\t' '\n' | head -n "-$KEEP")
for old in "${OLD[@]}"; do
    [ -n "$old" ] || continue
    SNAPS="$(aws_ ec2 describe-images --image-ids "$old" --query 'Images[0].BlockDeviceMappings[].Ebs.SnapshotId' --output text)"
    aws_ ec2 deregister-image --image-id "$old"
    for snap in $SNAPS; do aws_ ec2 delete-snapshot --snapshot-id "$snap"; done
    echo "Removed older image $old"
done

if [ "$APPLY" = 1 ]; then
    PARAMS="$(aws_ cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Parameters[].ParameterKey' --output text |
        tr '\t' '\n' | grep -v '^NodeImage$' | sed 's/.*/ParameterKey=&,UsePreviousValue=true/' | tr '\n' ' ')"
    # shellcheck disable=SC2086
    aws_ cloudformation update-stack --stack-name "$STACK" --use-previous-template --capabilities CAPABILITY_IAM CAPABILITY_NAMED_IAM \
        --parameters $PARAMS "ParameterKey=NodeImage,ParameterValue=$IMAGE" >/dev/null
    aws_ cloudformation wait stack-update-complete --stack-name "$STACK"
    echo "Stack $STACK now launches nodes from $IMAGE"
else
    echo "To use it: bash deploy/aws/bake-node-image.sh --apply, or update the stack parameter NodeImage=$IMAGE"
fi
