#!/usr/bin/env bash
# macOS CI only. Trusts or untrusts the self-signed "Aven Self-Signed Code
# Signing" certificate from CSC_LINK (base64 .p12) / CSC_KEY_PASSWORD.
#
#   scripts/ci/mac-cert.sh trust     before electron-builder: its identity
#                                    lookup (security find-identity -v) only
#                                    lists trusted identities
#   scripts/ci/mac-cert.sh untrust   after signing, so later checks see the
#                                    certificate the way users' Macs do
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
    sudo security add-trusted-cert -d -r trustRoot -p codeSign -k "$SYSTEM" "$pem"
    echo "trusted \"$NAME\" for code signing"
    ;;
  untrust)
    [ -f "$pem" ] || { echo "nothing to untrust"; exit 0; }
    sudo security remove-trusted-cert -d "$pem" || true
    sudo security delete-certificate -c "$NAME" "$SYSTEM" >/dev/null 2>&1 || true
    echo "removed trust for \"$NAME\""
    ;;
  *)
    echo "usage: $0 trust|untrust" >&2
    exit 2
    ;;
esac
