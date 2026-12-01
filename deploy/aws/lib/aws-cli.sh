# shellcheck shell=bash
# Shared by main-setup.sh and node-setup.sh (sourced): installs the AWS CLI v2 from AWS's own download rather than
# the Snap store, whose outages (2026-12-01) stopped every new node at setup.
#
# arion_install_aws_cli   no-op when `aws` is already installed; otherwise downloads the official zip for this
#                         machine's architecture (with retries), installs to /usr/local (aws in /usr/local/bin)
# ARION_AWS_CLI_URL overrides the download address, ARION_AWS_CLI_PREFIX the install prefix (tests).
arion_install_aws_cli() {
    if command -v aws >/dev/null 2>&1; then return 0; fi
    local arch url prefix tmp
    arch="$(uname -m)"   # aarch64 (Graviton) or x86_64
    url="${ARION_AWS_CLI_URL:-https://awscli.amazonaws.com/awscli-exe-linux-${arch}.zip}"
    prefix="${ARION_AWS_CLI_PREFIX:-/usr/local}"
    command -v unzip >/dev/null 2>&1 || apt-get install -y -q unzip
    tmp="$(mktemp -d)"
    curl -fsSL --retry 5 --retry-delay 5 --retry-all-errors --connect-timeout 20 -o "$tmp/awscliv2.zip" "$url"
    unzip -q "$tmp/awscliv2.zip" -d "$tmp"
    "$tmp/aws/install" --install-dir "$prefix/aws-cli" --bin-dir "$prefix/bin" --update
    rm -rf "$tmp"
    "$prefix/bin/aws" --version
}
