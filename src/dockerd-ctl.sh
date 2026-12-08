#!/bin/bash

# The Daemon controller: starts, stops and inspects the workspace's embedded
# rootless Docker daemon on demand, as the ubuntu user — no systemd, no sudo.
# Docker itself is not baked into the image: the controller only drives what
# dockerd-rootless and docker resolve on PATH (the docker Bundle installs
# them), so it never looks at the Bundle's skip variable — a volume
# provisioned with the skip can `nix profile add nixpkgs#docker` later and
# just work.

# Fail on errors, unset vars, and pipefail for robust startup
set -euo pipefail

# id's exit status is irrelevant here: the string comparison is the check.
# shellcheck disable=SC2312
if [[ "$(id --user --name)" != 'ubuntu' ]]; then
  echo 'dockerd-ctl must be run as the ubuntu user.' >&2
  exit 1
fi

# Ephemeral daemon state lives together in the runtime directory: the PID
# file, the socket, the log and rootlesskit's state directory. The image
# bakes XDG_RUNTIME_DIR, so the default below only covers shells that skip
# it — the same location rootless Docker picks anyway.
RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"
PID_FILE="${RUNTIME_DIR}/dockerd.pid"
LOG_FILE="${RUNTIME_DIR}/dockerd.log"
STATE_DIR="${RUNTIME_DIR}/dockerd-rootless"
SOCKET_PATH="${RUNTIME_DIR}/docker.sock"

export XDG_RUNTIME_DIR="${RUNTIME_DIR}"
export DOCKER_HOST="${DOCKER_HOST:-unix://${SOCKET_PATH}}"

START_TIMEOUT="${DOCKERD_START_TIMEOUT:-30}"
STOP_TIMEOUT="${DOCKERD_STOP_TIMEOUT:-30}"

usage() {
  echo 'Usage: dockerd-ctl <start|stop|restart|status|logs [tail-args...]>' >&2
}

read_pid() {
  # $1: the PID file. Prints the recorded PID and returns 0 only when the
  # file is readable and holds a single number; missing, unreadable and
  # garbage records all return 1, so callers treat every unusable state
  # alike (an unprovisioned runtime directory is not an error).
  local pid_file="${1}"
  local pid

  [[ -r "${pid_file}" ]] || return 1
  pid="$(< "${pid_file}")"
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "${pid}"
}

pid_alive() {
  # $1: a PID. Returns 0 only while that PID is live AND /proc says its
  # executable is rootlesskit: PID numbers get recycled (a container restart
  # renumbers the whole process tree), and dockerd-rootless itself is a
  # wrapper shell until it execs — neither may pass for the running daemon.
  # The freshly spawned child is exempt: cmd_start probes plain liveness
  # during that launch window, where comm matching would misreport.
  local pid="${1}"
  local comm=''

  # bash builtin kill has no long options; signal 0 probes liveness only.
  kill -0 "${pid}" 2> /dev/null || return 1
  [[ -r "/proc/${pid}/comm" ]] || return 1
  comm="$(< "/proc/${pid}/comm")"
  [[ "${comm}" == 'rootlesskit' ]]
}

host_matches_runtime() {
  # $1: the socket path the runtime directory implies; $2: the DOCKER_HOST
  # in effect. The daemon listens on that socket by construction, so a
  # DOCKER_HOST pointed anywhere else can only make the readiness probe
  # wait on a socket nothing serves — start, restart and status refuse
  # instead (require_consistent_host), and the operator overrides both
  # variables together.
  [[ "${2}" == "unix://${1}" ]]
}

require_consistent_host() {
  # The fail-fast of the mismatch above. stop and logs skip it: they work
  # on files, never on the socket.
  # shellcheck disable=SC2310
  if ! host_matches_runtime "${SOCKET_PATH}" "${DOCKER_HOST}"; then
    echo "DOCKER_HOST (${DOCKER_HOST}) does not point at ${SOCKET_PATH}: override DOCKER_HOST and XDG_RUNTIME_DIR together." >&2
    exit 1
  fi
}

daemon_ready() {
  command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1
}

require_binaries() {
  if ! command -v dockerd-rootless > /dev/null 2>&1; then
    echo 'dockerd-rootless is not on PATH. Install the docker Bundle (nix profile add nixpkgs#docker).' >&2
    exit 1
  fi
  if ! command -v docker > /dev/null 2>&1; then
    echo 'docker is not on PATH. Install the docker Bundle (nix profile add nixpkgs#docker).' >&2
    exit 1
  fi
}

cleanup_stale_state() {
  # Whatever a dead daemon left behind must not survive into the new launch:
  # a stale socket or state directory would confuse rootlesskit at startup.
  # The three names below are the start-time twin of the entrypoint's
  # ensure_runtime_dir, which removes the same three at boot time: two
  # scripts, two users (ubuntu here, root there), two lifecycles, one list
  # of names — a change to one list is a change to both, and the other
  # script's comment says so too.
  rm --force --recursive "${PID_FILE}" "${STATE_DIR}" "${SOCKET_PATH}"
}

print_log_tail() {
  # A failed start or a timeout needs the daemon's own words, not just the
  # controller's verdict — the log is the only witness of why it died.
  if [[ -r "${LOG_FILE}" ]]; then
    echo '--- dockerd.log (tail) ---' >&2
    tail --lines=40 "${LOG_FILE}" >&2 || true
  fi
}

cmd_start() {
  require_binaries

  # Idempotence: a recorded PID that passes the rootlesskit guard AND
  # answers docker info means the daemon is already up — starting again
  # must change nothing. The probes ride `if` on purpose: the helpers speak
  # through their exit status, and `if` is the one context where set -e
  # lets a non-zero arrive as data instead of an abort.
  local existing_pid=''
  # shellcheck disable=SC2310
  if existing_pid="$(read_pid "${PID_FILE}")"; then
    # shellcheck disable=SC2310
    if pid_alive "${existing_pid}"; then
      # shellcheck disable=SC2310
      if daemon_ready; then
        echo "dockerd-rootless is already running (pid=${existing_pid}, host=${DOCKER_HOST})."
        return 0
      fi
      echo "dockerd-rootless (pid=${existing_pid}) is alive but not answering docker info; inspect 'dockerd-ctl logs' or run 'dockerd-ctl restart'." >&2
      return 1
    fi
  fi

  # No usable record: assert the runtime directory (mode 0700 — rootless
  # Docker refuses a group- or world-accessible one) and clear whatever the
  # dead daemon left behind.
  mkdir --parents "${RUNTIME_DIR}"
  chmod 0700 "${RUNTIME_DIR}"
  cleanup_stale_state

  # The marker timestamps every launch in the log. A failing date must not
  # abort the start itself — the timestamp is best-effort bookkeeping.
  # shellcheck disable=SC2312
  printf '=== dockerd-ctl start (%s) ===\n' "$(date --iso-8601=seconds)" >> "${LOG_FILE}"

  nohup dockerd-rootless < /dev/null >> "${LOG_FILE}" 2>&1 &
  local pid="${!}"
  printf '%s\n' "${pid}" > "${PID_FILE}"

  # Plain liveness on the child during the wait: the wrapper's sh has not
  # exec'd rootlesskit yet when the first probe lands, so the comm guard
  # would misreport the just-launched daemon as foreign. Dead child means
  # the launch failed — the PID file is retracted and the log speaks.
  local deadline=$((SECONDS + START_TIMEOUT))
  while ((SECONDS < deadline)); do
    if ! kill -0 "${pid}" 2> /dev/null; then
      echo "dockerd-rootless (pid=${pid}) exited during startup." >&2
      rm --force "${PID_FILE}"
      print_log_tail
      return 1
    fi
    # shellcheck disable=SC2310
    if daemon_ready; then
      echo "dockerd-rootless started (pid=${pid}, host=${DOCKER_HOST})."
      return 0
    fi
    sleep 0.5
  done

  echo "Timed out after ${START_TIMEOUT}s waiting for dockerd-rootless (pid=${pid}) to become ready." >&2
  print_log_tail
  return 1
}

cmd_stop() {
  local pid=''
  # Idempotent in both directions: no record at all, or a record whose PID
  # is dead — both mean the daemon is already down, and both leave the
  # runtime directory clean instead of carrying a lie forward.
  # shellcheck disable=SC2310
  if ! pid="$(read_pid "${PID_FILE}")"; then
    rm --force "${PID_FILE}"
    echo 'dockerd-rootless is already stopped.'
    return 0
  fi

  # shellcheck disable=SC2310
  if ! pid_alive "${pid}"; then
    rm --force "${PID_FILE}"
    echo 'dockerd-rootless is already stopped (removed a stale PID file).'
    return 0
  fi

  # bash builtin kill has no long option for --signal.
  kill -s TERM "${pid}" 2> /dev/null || true

  # SIGTERM first: dockerd shuts its containerd child down cleanly. Only a
  # daemon that ignores the grace period earns the SIGKILL, with a warning.
  local deadline=$((SECONDS + STOP_TIMEOUT))
  while ((SECONDS < deadline)); do
    # shellcheck disable=SC2310
    if ! pid_alive "${pid}"; then
      rm --force "${PID_FILE}"
      echo "dockerd-rootless stopped (pid=${pid})."
      return 0
    fi
    sleep 0.5
  done

  echo "dockerd-rootless (pid=${pid}) did not exit within ${STOP_TIMEOUT}s; sending SIGKILL." >&2
  kill -s KILL "${pid}" 2> /dev/null || true
  sleep 0.5
  rm --force "${PID_FILE}"
  return 0
}

cmd_status() {
  local pid=''
  # Healthy means all three at once: a recorded PID, alive under the
  # rootlesskit guard, and answering docker info — one line on stdout,
  # exit 0 only when all hold.
  # shellcheck disable=SC2310
  if pid="$(read_pid "${PID_FILE}")" && pid_alive "${pid}" && daemon_ready; then
    echo "running (pid=${pid}, host=${DOCKER_HOST})"
    return 0
  fi

  echo 'stopped'
  return 1
}

cmd_logs() {
  if [[ ! -r "${LOG_FILE}" ]]; then
    echo "No daemon log found at ${LOG_FILE}." >&2
    return 1
  fi

  # Bare logs prints the whole log; any extra arguments ride through to
  # tail (dockerd-ctl logs --lines=40, -f, ...), the file appended last.
  if [[ $# -eq 0 ]]; then
    cat "${LOG_FILE}"
  else
    exec tail "$@" "${LOG_FILE}"
  fi
}

main() {
  if [[ $# -lt 1 ]]; then
    usage
    exit 1
  fi

  local subcommand="${1}"
  shift

  case "${subcommand}" in
    start)
      require_consistent_host
      cmd_start
      ;;
    stop)
      cmd_stop
      ;;
    restart)
      # The host check precedes the stop: a refusal must never leave the
      # daemon down.
      require_consistent_host
      cmd_stop
      cmd_start
      ;;
    status)
      require_consistent_host
      cmd_status
      ;;
    logs)
      # The only subcommand with arguments of its own: extras ride through
      # to tail.
      cmd_logs "$@"
      ;;
    *)
      usage
      exit 1
      ;;
  esac
}

main "$@"
