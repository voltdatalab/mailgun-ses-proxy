#!/bin/sh
set -eu
case "${1:-}" in
  simulation) export RETENTION_MODE=simulate; set -- nightly ;;
  nightly) set -- nightly ;;
  *) printf '%s\n' 'unsupported unit instance' >&2; exit 64 ;;
esac
exec /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/scripts/retention-routine.mjs "$@"