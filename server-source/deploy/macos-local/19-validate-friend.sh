#!/bin/sh
set -eu

# These values are substituted into nginx directives by the upstream entrypoint.
invalid() { echo "Invalid friend gateway host, HTTPS origin or bind address." >&2; exit 1; }
case "$AKFES_FRIEND_BIND" in 0.0.0.0|127.0.0.1) ;; *) invalid ;; esac
printf '%s\n' "$AKFES_FRIEND_HOST" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' || invalid
case "$AKFES_FRIEND_HOST" in *[!a-z0-9.-]*) invalid ;; esac
case "$AKFES_FRIEND_ORIGIN" in
    "https://$AKFES_FRIEND_HOST") ;;
    "https://$AKFES_FRIEND_HOST:"*)
        port=${AKFES_FRIEND_ORIGIN#"https://$AKFES_FRIEND_HOST:"}
        case "$port" in ""|0*|*[!0-9]*) invalid ;; esac
        [ "${#port}" -le 5 ] && [ "$port" -le 65535 ] || invalid ;;
    *) invalid ;;
esac
