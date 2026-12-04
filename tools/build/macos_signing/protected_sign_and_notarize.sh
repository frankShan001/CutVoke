#!/bin/bash
# Run only on a fresh GitHub-hosted macOS VM after protected environment review.
set +x
set -euo pipefail
umask 077

if [[ "$GITHUB_REPOSITORY" != frankShan001/CutVoke || "$GITHUB_REF" != refs/heads/main ||
      "$GITHUB_EVENT_NAME" != workflow_dispatch || "$GITHUB_ACTOR" != "$GITHUB_REPOSITORY_OWNER" ||
      "$(uname -s)" != Darwin ]]; then
  echo "Refusing signing outside the owner's protected main dispatch on macOS" >&2
  exit 1
fi
mode="${1:-legacy}"
[[ "$mode" == legacy || "$mode" == --sign-only ]]
required=(MACOS_P12_BASE64 MACOS_P12_PASSWORD MACOS_TEAM_ID MACOS_CERT_SHA1)
if [[ "$mode" == --sign-only ]]; then
  [[ -z "${GH_TOKEN:-}" && -z "${MACOS_NOTARY_APPLE_ID:-}" && -z "${MACOS_NOTARY_APP_PASSWORD:-}" ]]
else
  required+=(MACOS_NOTARY_APPLE_ID MACOS_NOTARY_APP_PASSWORD)
fi
for key in "${required[@]}"; do
  if [[ -z "${!key:-}" ]]; then echo "Protected environment missing: $key" >&2; exit 1; fi
done
[[ "$MACOS_CERT_SHA1" =~ ^[0-9A-F]{40}$ && "$MACOS_TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]
stage="$RUNNER_TEMP/sign-stage"
out="$RUNNER_TEMP/verified-notarized"
src="$GITHUB_WORKSPACE/tools/build/macos_signing"
# codesign's explicit keychain pins identity selection, but Security also
# uses the user's search list when resolving the signing key/chain on CI.
search_list=$(/usr/bin/security list-keychains -d user)
old_keychains=()
quoted_entry='^[[:space:]]*"([^"\\]+)"[[:space:]]*$'
while IFS= read -r entry; do
  [[ -z "$entry" ]] && continue
  if ! [[ "$entry" =~ $quoted_entry && "${BASH_REMATCH[1]}" == /* ]]; then
    echo "Unexpected signing runner keychain list; refusing to modify it" >&2
    exit 1
  fi
  old_keychains+=("${BASH_REMATCH[1]}")
done <<< "$search_list"
if (( ${#old_keychains[@]} == 0 )); then
  echo "No signing runner keychain search list to preserve" >&2
  exit 1
fi
safe="$(mktemp -d "$RUNNER_TEMP/cutvoke-keychain.XXXXXX")"
keychain="$safe/signing.keychain-db"
search_list_changed=0
restore_keychain_search_list() {
  if (( search_list_changed )); then
    /usr/bin/security list-keychains -d user -s "${old_keychains[@]}" || return 1
    search_list_changed=0
  fi
}
cleanup() {
  restore_keychain_search_list || echo "Could not restore runner keychain search list" >&2
  /usr/bin/security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -f "$safe/publisher.p12"
  rmdir "$safe" 2>/dev/null || true
}
trap cleanup EXIT
pass="$(/usr/bin/openssl rand -hex 32)"
echo "::add-mask::$pass"
python3 - "$safe/publisher.p12" <<'PY'
import base64, os, sys
from pathlib import Path
data = base64.b64decode(os.environ["MACOS_P12_BASE64"], validate=True)
if not (256 < len(data) < 64 * 1024):
    raise SystemExit("invalid publisher PKCS12 size")
Path(sys.argv[1]).write_bytes(data)
PY
unset MACOS_P12_BASE64
/usr/bin/security create-keychain -p "$pass" "$keychain"
/usr/bin/security set-keychain-settings -lut 3600 "$keychain"
/usr/bin/security unlock-keychain -p "$pass" "$keychain"
/usr/bin/security import "$safe/publisher.p12" -P "$MACOS_P12_PASSWORD" -T /usr/bin/codesign -t cert -f pkcs12 -k "$keychain"
unset MACOS_P12_PASSWORD
rm -f "$safe/publisher.p12"
/usr/bin/security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$keychain" >/dev/null
unset pass
search_list_changed=1
/usr/bin/security list-keychains -d user -s "$keychain" "${old_keychains[@]}"
/usr/bin/security find-identity -v -p codesigning "$keychain" |
  awk -v wanted="$MACOS_CERT_SHA1" '$2 == wanted && /Developer ID Application:/ { match_count++ } END { exit(match_count == 1 ? 0 : 1) }'
app_name="$(python3 - "$stage/receipt.json" <<'PY'
import json, re, sys
from pathlib import Path
r=json.loads(Path(sys.argv[1]).read_bytes())
name=r["root"]
if not re.fullmatch(r"CutVoke-\d+\.\d+\.\d+-macos-(arm64|x64)", name):
    raise SystemExit("invalid stage")
print(name)
PY
)"
# Only signing material and the pinned Team ID are needed by these in-repo tools.
/usr/bin/env -u MACOS_NOTARY_APPLE_ID -u MACOS_NOTARY_APP_PASSWORD python3 "$src/sign_staged_macos.py" \
  "$stage/$app_name/CutVoke.app" "$stage/receipt.json" --identity "$MACOS_CERT_SHA1" --keychain "$keychain" --team "$MACOS_TEAM_ID"
if [[ "$mode" == --sign-only ]]; then
  restore_keychain_search_list
  /usr/bin/security delete-keychain "$keychain"
  [[ ! -e "$keychain" && ! -e "$safe/publisher.p12" ]]
  exit 0
fi
/usr/bin/xcrun notarytool store-credentials cutvoke-notary \
  --apple-id "$MACOS_NOTARY_APPLE_ID" --team-id "$MACOS_TEAM_ID" \
  --password "$MACOS_NOTARY_APP_PASSWORD" --keychain "$keychain"
unset MACOS_NOTARY_APPLE_ID MACOS_NOTARY_APP_PASSWORD
python3 "$src/notarize_macos_staging.py" "$stage" cutvoke-notary "$keychain" "$MACOS_TEAM_ID" "$out" \
  --wait-seconds "${CUTVOKE_NOTARY_WAIT_SECONDS:-2400}"
# Signing verification is complete; restore and delete before any later stage.
restore_keychain_search_list
/usr/bin/security delete-keychain "$keychain"
[[ ! -e "$keychain" && ! -e "$safe/publisher.p12" ]]
# This step itself never uploads or publishes a release.
python3 - "$out/download-info.json" <<'PY'
import json, sys
from pathlib import Path
d=json.loads(Path(sys.argv[1]).read_bytes())
print(json.dumps({p:d[p] for p in ("commit","version","platform","sha256","bytes","quarantinedFinderLaunchAccepted")}))
PY
