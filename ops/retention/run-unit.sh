#!/bin/sh
set -eu
export AWS_SHARED_CREDENTIALS_FILE="${CREDENTIALS_DIRECTORY:?}/aws-credentials"
case "${1:-}" in
  check) exec /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/scripts/retention-access-check.mjs check ;;
  simulation) export RETENTION_MODE=simulate; set -- nightly ;;
  nightly) set -- nightly ;;
  *) printf '%s\n' 'unsupported unit instance' >&2; exit 64 ;;
esac
exec /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/scripts/retention-routine.mjs "$@"