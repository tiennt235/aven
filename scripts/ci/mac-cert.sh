#!/usr/bin/env bash
# macOS CI only. Trusts the self-signed "Aven Self-Signed Code Signing"
# certificate from CSC_LINK (base64 .p12) / CSC_KEY_PASSWORD for code
# signing, before electron-builder: its identity lookup (security
# find-identity -v) only lists trusted identities.
#
#   scripts/ci/mac-cert.sh trust
#
# There is no untrust: removing the trust waits for a GUI authorization that
# a runner never answers. Signing runners are thrown away instead, and the
# checks that must see the certificate as users' Macs do run on a fresh
# runner (update-gate.yml). sudo -n fails instead of waiting for a password.
#
# Prints nothing from the certificate or key. Only the public certificate is
# written to disk (RUNNER_TEMP), the .p12 copy is removed at once.
set -euo pipefail

NAME="Aven Self-Signed Code Signing"
SYSTEM=/Library/Keychains/System.keychain
dir="${RUNNER_TEMP:?RUNNER_TEMP not set}/aven-cert"
pem="$dir/cert.pem"

case "${1:-}" in
  trust)
    : "${CSC_LINK:?CSC_LINK not set}" "${CSC_KEY_PASSWORD:?CSC_KEY_PASSWORD not set}"
    umask 077
    mkdir -p "$dir"
    kc="$dir/extract.keychain-db"
    kcpw="$(uuidgen)"
    trap 'rm -f "$dir/cert.p12"; security delete-keychain "$kc" >/dev/null 2>&1 || true' EXIT
    printf '%s' "$CSC_LINK" | base64 --decode > "$dir/cert.p12"
    security create-keychain -p "$kcpw" "$kc" >/dev/null
    security import "$dir/cert.p12" -k "$kc" -f pkcs12 -P "$CSC_KEY_PASSWORD" >/dev/null
    security find-certificate -c "$NAME" -p "$kc" > "$pem"
    [ -s "$pem" ] || { echo "no certificate named \"$NAME\" in CSC_LINK" >&2; exit 1; }
    sudo -n security add-trusted-cert -d -r trustRoot -p codeSign -k "$SYSTEM" "$pem"
    echo "trusted \"$NAME\" for code signing"
    ;;
  *)
    echo "usage: $0 trust" >&2
    exit 2
    ;;
esac
