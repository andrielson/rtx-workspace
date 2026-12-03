#!/bin/bash

# PROTOTYPE: First-party Daemon controller for the embedded rootless Docker
# daemon (see wayfinder map #55, ticket #61, prototype #62).

set -euo pipefail

# id's exit status is irrelevant here: the string comparison is the check.
# shellcheck disable=SC2312
if [[ "$(id --user --name)" != 'ubuntu' ]]; then
  echo 'dockerd-ctl must be run as the ubuntu user (not root).' >&2
  exit 1
fi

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
  if [[ -r "${PID_FILE}" ]]; then
    local pid
    pid="$(< "${PID_FILE}")"
    if [[ "${pid}" =~ ^[0-9]+$ ]]; then
      printf '%s' "${pid}"
      return 0
    fi
  fi
  return 1
}

pid_alive() {
  local pid="${1}"
  # bash builtin kill has no long option for signal 0. Checking /proc/<pid>/comm
  # prevents a recycled PID (e.g. after container restart) from matching once
  # rootlesskit has exec'd.
  if ! kill -0 "${pid}" 2> /dev/null; then
    return 1
  fi
  local comm=''
  [[ -r "/proc/${pid}/comm" ]] && comm="$(< "/proc/${pid}/comm")"
  [[ "${comm}" == 'rootlesskit' ]]
}

daemon_ready() {
  command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1
}

require_binaries() {
  if ! command -v dockerd-rootless > /dev/null 2>&1; then
    echo 'dockerd-rootless is not on PATH. Install the docker bundle (e.g. nix profile add nixpkgs#docker).' >&2
    exit 1
  fi
  if ! command -v docker > /dev/null 2>&1; then
    echo 'docker CLI is not on PATH. Install the docker bundle (e.g. nix profile add nixpkgs#docker).' >&2
    exit 1
  fi
}

cleanup_stale_state() {
  rm --force --recursive "${PID_FILE}" "${STATE_DIR}" "${SOCKET_PATH}"
}

print_log_tail() {
  if [[ -r "${LOG_FILE}" ]]; then
    echo '--- dockerd.log (tail) ---' >&2
    tail --lines=40 "${LOG_FILE}" >&2 || true
  fi
}

cmd_start() {
  require_binaries

  local existing_pid=''
  # shellcheck disable=SC2310
  if existing_pid="$(read_pid)"; then
    # shellcheck disable=SC2310
    if pid_alive "${existing_pid}"; then
      # shellcheck disable=SC2310
      if daemon_ready; then
        echo "dockerd-rootless is already running (pid=${existing_pid}, host=${DOCKER_HOST})."
        return 0
      fi
      echo "dockerd-rootless process (pid=${existing_pid}) is alive but not responding; inspect 'dockerd-ctl logs' or run 'dockerd-ctl restart'." >&2
      return 1
    fi
  fi

  mkdir --parents "${RUNTIME_DIR}"
  chmod 0700 "${RUNTIME_DIR}"
  cleanup_stale_state

  # A failing date must not abort startup; the marker timestamp is best-effort.
  # shellcheck disable=SC2312
  printf '=== dockerd-ctl start (%s) ===\n' "$(date --iso-8601=seconds)" >> "${LOG_FILE}"

  nohup dockerd-rootless < /dev/null >> "${LOG_FILE}" 2>&1 &
  local pid=$!
  printf '%s\n' "${pid}" > "${PID_FILE}"

  local deadline=$((SECONDS + START_TIMEOUT))
  while ((SECONDS < deadline)); do
    # During startup the wrapper shell may still be transitioning through sh
    # before exec'ing rootlesskit, so check raw liveness on the child PID we
    # just spawned.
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
  # shellcheck disable=SC2310
  if ! pid="$(read_pid)"; then
    rm --force "${PID_FILE}"
    echo 'dockerd-rootless is already stopped.'
    return 0
  fi

  # shellcheck disable=SC2310
  if ! pid_alive "${pid}"; then
    rm --force "${PID_FILE}"
    echo 'dockerd-rootless is already stopped (removed stale PID file).'
    return 0
  fi

  # bash builtin kill has no long option for -s.
  kill -s TERM "${pid}" 2> /dev/null || true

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

  echo "dockerd-rootless (pid=${pid}) did not exit after ${STOP_TIMEOUT}s; sending SIGKILL." >&2
  kill -s KILL "${pid}" 2> /dev/null || true
  sleep 0.5
  rm --force "${PID_FILE}"
  return 0
}

cmd_status() {
  local pid=''
  # shellcheck disable=SC2310
  if pid="$(read_pid)" && pid_alive "${pid}" && daemon_ready; then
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
      cmd_start "$@"
      ;;
    stop)
      cmd_stop "$@"
      ;;
    restart)
      cmd_stop
      cmd_start
      ;;
    status)
      cmd_status "$@"
      ;;
    logs)
      cmd_logs "$@"
      ;;
    *)
      usage
      exit 1
      ;;
  esac
}

main "$@"
