#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
TOPIC=""
SESSION_ID=""
MODEL=""
ENTITY_DIR=""
WAIT_PID=""
WAIT_TIMEOUT_SECONDS=0
FORCE_RESTART=false
REASON="safe gateway restart"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --topic) TOPIC="$2"; shift 2 ;;
    --session-id) SESSION_ID="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --wait-pid) WAIT_PID="$2"; shift 2 ;;
    --wait-timeout-seconds) WAIT_TIMEOUT_SECONDS="$2"; shift 2 ;;
    --force) FORCE_RESTART=true; shift ;;
    --reason) REASON="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$TOPIC" ]]; then
  echo "missing required --topic <mapping-name>" >&2
  exit 2
fi

cd "$ROOT"
mkdir -p .telepi/cache/restart-workers
LOG=".telepi/cache/restart-workers/$(date -u +%Y%m%dT%H%M%SZ)-${TOPIC//[^A-Za-z0-9_.-]/_}.log"

if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

resolve_topic_field() {
  local field="$1"
  node --input-type=module -e '
    import { readConfig, findTopicByName, getAgent, resolveEntityDir, resolveTopicModel, resolveTopicSession } from "./src/config.js";
    const [topicName, field] = process.argv.slice(1);
    const config = readConfig("config/telepi.yaml");
    const topic = findTopicByName(config, topicName);
    if (!topic) process.exit(3);
    const agent = getAgent(config, topic.agent);
    const session = resolveTopicSession(config, topic, { agent });
    const values = {
      sessionId: session.id,
      cwd: session.cwd,
      model: resolveTopicModel(config, topic, agent) || "",
      entityDir: resolveEntityDir(config, agent),
    };
    process.stdout.write(values[field] || "");
  ' "$TOPIC" "$field"
}

if [[ -z "$SESSION_ID" ]]; then
  SESSION_ID="$(resolve_topic_field sessionId)"
fi
if [[ -z "$MODEL" ]]; then
  MODEL="$(resolve_topic_field model)"
fi
ENTITY_DIR="$(resolve_topic_field entityDir)"
WORK_DIR="$(resolve_topic_field cwd)"
if [[ -z "$WORK_DIR" ]]; then
  WORK_DIR="$ROOT"
fi

report_failure() {
  local text="$1"
  node bin/telepi.js topic:send --topic "$TOPIC" --quote --text "$text" >/dev/null 2>&1 || true
}

# kill -0 also succeeds for a zombie, which a just-exited pi child can briefly
# be before its gateway parent reaps it. Waiting on that costs the worker the
# window it needs: the gateway can start the next turn in the live session while
# the worker is still parked. Treat a zombie as exited.
pid_is_running() {
  local pid="$1" state
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  state="$(ps -o stat= -p "$pid" 2>/dev/null | tr -d '[:space:]')"
  [[ -n "$state" && "$state" != Z* ]]
}

if [[ -n "$WAIT_PID" && "$WAIT_PID" =~ ^[0-9]+$ ]]; then
  started_waiting_at=$(date +%s)
  while pid_is_running "$WAIT_PID"; do
    if (( WAIT_TIMEOUT_SECONDS > 0 && $(date +%s) - started_waiting_at >= WAIT_TIMEOUT_SECONDS )); then
      report_failure "⚠️ Safe gateway restart worker timed out waiting for pi process $WAIT_PID to exit. No restart attempted. Log: $ROOT/$LOG"
      exit 1
    fi
    sleep 1
  done
  printf 'waited for pi process %s until %s\n' "$WAIT_PID" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$ROOT/$LOG"
fi

RESTART_COMMAND="$ROOT/scripts/restart-gateway-when-idle.sh"
RESTART_MODE_RULE="This is a normal drain-first restart. Do not add --force."
if [[ "$FORCE_RESTART" == true ]]; then
  RESTART_COMMAND+=" --force"
  RESTART_MODE_RULE="This is an explicitly requested forced recovery restart. Active gateway child processes may be terminated."
fi

PROMPT=$(cat <<EOF
/skill:telepi-gateway-restart
You are the mapped topic agent running in a detached safe gateway restart worker, outside the telepi gateway cgroup.

Reason: $REASON

Do the full safe restart cycle now:
1. Re-read the gateway restart skill and telepi-dev manual if needed.
2. Verify the repository is in a sane state for restart (syntax/config checks if relevant and quick enough).
3. Run: $RESTART_COMMAND
   $RESTART_MODE_RULE
4. Verify systemd reports it active and .telepi/gateway.log contains a fresh "telepi gateway connected" line after the restart.
5. Send the final result back with: node bin/telepi.js topic:send --topic "$TOPIC" --quote --text "..."

Rules:
- Do not use topic:prompt.
- Do not schedule another restart worker.
- Never call systemctl restart directly; use the exact restart-gateway-when-idle.sh command above.
- Do not rely on Telegram tools; use bash and topic:send.
- If verification fails, still report with topic:send including the failure and the last useful gateway log lines.
- Keep the final Telegram report concise.
EOF
)

PI_ARGS=(
  --print
  --session-id "$SESSION_ID"
  --session-dir "$ROOT/.telepi/pi-sessions"
  # The repo root is the project; the entity folder is only the agent home.
  # Keep host-global context files out and append the entity identity explicitly.
  --no-context-files
)
if [[ -f "$ENTITY_DIR/AGENTS.md" ]]; then
  PI_ARGS+=(--append-system-prompt "$ENTITY_DIR/AGENTS.md")
fi
for skill in \
  "$ROOT/skills/telepi-dev/SKILL.md" \
  "$ROOT/skills/telepi-gateway-restart/SKILL.md"; do
  if [[ -f "$skill" ]]; then
    PI_ARGS+=(--skill "$skill")
  fi
done
if [[ -n "$MODEL" ]]; then
  PI_ARGS+=(--model "$MODEL")
fi

PI_BIN="${TELEPI_PI_BIN:-}"
if [[ -n "$PI_BIN" && ! -x "$PI_BIN" ]]; then
  report_failure "⚠️ Safe gateway restart worker found an invalid TELEPI_PI_BIN: $PI_BIN"
  exit 1
fi
if [[ -z "$PI_BIN" ]]; then
  for candidate in \
    "$(command -v pi || true)" \
    "$HOME/.nix-profile/bin/pi" \
    "$HOME/.local/bin/pi" \
    "$HOME/.local/share/pnpm/pi"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      PI_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$PI_BIN" ]]; then
  report_failure "⚠️ Safe gateway restart worker could not find the pi CLI. Set TELEPI_PI_BIN to its absolute path."
  exit 1
fi

set +e
(
  cd "$WORK_DIR"
  "$PI_BIN" "${PI_ARGS[@]}" "$PROMPT"
) >>"$ROOT/$LOG" 2>&1
code=$?
set -e

if [[ $code -ne 0 ]]; then
  tail_text="$(tail -40 "$ROOT/$LOG" 2>/dev/null | sed -e 's/[`$]/_/g' | head -c 2500)"
  report_failure "⚠️ Detached safe gateway restart worker failed before reporting (exit $code). Log: $ROOT/$LOG

$tail_text"
  exit "$code"
fi
