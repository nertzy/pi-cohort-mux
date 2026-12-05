#!/bin/sh
# Rex assigns the block ID. Publish it atomically before reading the FIFO;
# if rollback won the race, remove only our own block instead.
fifo=$1
session=$2
parent=$3
bootstrap=$4
shift 4
uuid='[0-9a-f]'
group="$uuid$uuid$uuid$uuid"
case "${REX_BLOCK:-}" in
  "$parent") exit 70 ;;
  block:$group$group-$group-$group-$group-$group$group$group) ;;
  *) exit 70 ;;
esac
if ! ln -s "$REX_BLOCK" "${fifo%/*}/claim/owner"; then
  exec rex --autostart=false block close -s "$session" "$REX_BLOCK"
fi
exec /bin/sh "$bootstrap" "$fifo" "$@"
