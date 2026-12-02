#!/usr/bin/env bash
# ModelSwap CLI — swap and inspect the model loaded in a remote llama-server.
#
# Modes:
#   modelswap-swap.sh <model>    request a swap, then wait until the exact alias
#                                is verified loaded (service /status or a direct
#                                probe of the provider endpoint)
#   modelswap-swap.sh --list     list discoverable models from the control service
#   modelswap-swap.sh --status   show control-service state + what llama-server serves
#
# Configuration (environment overrides):
#   MODELSWAP_CONTROL_URL    control service base URL (default: http://192.168.2.3:8790)
#   MODELSWAP_TOKEN_FILE     KEY=VALUE file holding MODELSWAP_TOKEN (default: /home/cavt/modelswap/.env)
#   MODELSWAP_BASE_URL       llama-server endpoint for the direct probe (default: http://192.168.2.3:8080/v1)
#   MODELSWAP_READY_TIMEOUT_S  max seconds to wait for a swap (default: 180)

set -uo pipefail

CONTROL_URL="${MODELSWAP_CONTROL_URL:-http://192.168.2.3:8790}"
TOKEN_FILE="${MODELSWAP_TOKEN_FILE:-/home/cavt/modelswap/.env}"
BASE_URL="${MODELSWAP_BASE_URL:-http://192.168.2.3:8080/v1}"
READY_TIMEOUT_S="${MODELSWAP_READY_TIMEOUT_S:-180}"
POLL_S=2

# Read MODELSWAP_TOKEN from the token file (empty when missing/unset).
TOKEN="$(grep -E '^[[:space:]]*(export[[:space:]]+)?MODELSWAP_TOKEN=' "$TOKEN_FILE" 2>/dev/null \
  | head -1 | cut -d= -f2- | tr -d " \t\r\"'" || true)"

# Authenticated JSON request to the control service.
api() { # <method> <path> [json-body]
  local method="$1" path="$2" body="${3:-}"
  curl -fsS -m 6 -X "$method" "${CONTROL_URL}${path}" \
    ${TOKEN:+-H "Authorization: Bearer ${TOKEN}"} \
    -H 'Content-Type: application/json' \
    ${body:+-d "$body"}
}

# Id of the model llama-server reports as loaded, via the same endpoint OpenCode
# uses for chat. Empty when unreachable (e.g. server down or still loading).
probe_loaded() {
  curl -fsS -m 3 "${BASE_URL%/}/models" 2>/dev/null | jq -r '.data[0].id // empty' || true
}

# True when /status confirms <model> is active, ready and alias-verified.
status_verifies() { # <status-json> <model> <alias>
  jq -e --arg m "$2" --arg a "$3" \
    '.ready == true and .active == $m and ((.loadedModel // "") == $a or $a == "")' \
    <<<"$1" >/dev/null 2>&1
}

die() { echo "modelswap: $*" >&2; exit 1; }

cmd="${1:---status}"
case "$cmd" in
  --list)
    models="$(api GET /models)" || die "control service unreachable at ${CONTROL_URL}"
    jq -r '.[] | "\(.name)\talias=\(.alias // "-")\tctx=\(.ctxSize // "-")\tvision=\(.vision)"' <<<"$models"
    ;;

  --status)
    st="$(api GET /status 2>/dev/null || echo '{}')"
    loaded="$(probe_loaded)"
    printf 'service: %s\n' "$(jq -c '{active, state, ready, serverUp, loadedModel, message}' <<<"$st" 2>/dev/null || echo "$st")"
    printf 'llama  : %s\n' "${loaded:-(unreachable)}"
    ;;

  -h|--help)
    grep '^#' "$0" | sed -n '2,15p' | sed 's/^# \{0,1\}//'
    ;;

  *)
    model="$cmd"
    models="$(api GET /models)" || die "control service unreachable at ${CONTROL_URL}"
    alias_="$(jq -r --arg m "$model" '.[] | select(.name == $m) | .alias // empty' <<<"$models")"
    [ -n "$alias_" ] || die "unknown model '${model}' (see --list)"

    # Fast paths: already verified, either per the service or per direct probe.
    st="$(api GET /status 2>/dev/null || echo '{}')"
    if status_verifies "$st" "$model" "$alias_"; then
      echo "already active and verified: ${model} (${alias_})"
      exit 0
    fi
    loaded="$(probe_loaded)"
    if [ -n "$loaded" ] && [ "$loaded" = "$alias_" ]; then
      echo "already loaded (direct probe): ${model} (${alias_})"
      exit 0
    fi

    api POST /swap "{\"model\":\"${model}\"}" >/dev/null \
      || die "swap to ${model} rejected by control service"
    echo "swap requested: ${model} (alias ${alias_}) — waiting up to ${READY_TIMEOUT_S}s…"

    deadline=$(( $(date +%s) + READY_TIMEOUT_S ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
      sleep "$POLL_S"
      st="$(api GET /status 2>/dev/null || echo '{}')"
      state="$(jq -r '.state // "unknown"' <<<"$st" 2>/dev/null || echo unknown)"
      if [ "$state" = "error" ]; then
        die "swap to ${model} failed: $(jq -r '.message // "unknown error"' <<<"$st")"
      fi
      if status_verifies "$st" "$model" "$alias_"; then
        echo "ready and verified: ${model} (${alias_})"
        exit 0
      fi
      loaded="$(probe_loaded)"
      if [ -n "$loaded" ] && [ "$loaded" = "$alias_" ]; then
        echo "ready (direct probe): ${model} (${alias_})"
        exit 0
      fi
    done
    die "timed out after ${READY_TIMEOUT_S}s waiting for ${model} to load"
    ;;
esac
