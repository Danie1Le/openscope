#!/usr/bin/env bash
# Starts the engine of a release archive in a clean container, as README.txt tells a user to, and
# drives it over SCPI. The Release build workflow runs it.
#
#   packaging/check_archive.sh <openscope-engine-v...tar.gz> <image>
set -euo pipefail

archive=$1
image=$2
folder=$(basename "$archive" .tar.gz)
version=${folder#openscope-engine-v}
version=${version%-linux-*}

fail() {
  echo "::error::$image: $1" >&2
  exit 1
}

# Compares what $1 gave, $2, with what it should give, $3.
expect() {
  echo "$1 -> $2"
  [ "$2" = "$3" ] || fail "$1 gave '$2', not '$3'"
}

expect "Files" "$(tar --list --file "$archive" | LC_ALL=C sort | xargs)" \
  "$folder/ $folder/LICENSE $folder/README.txt $folder/THIRD-PARTY-LICENSES.txt $folder/openscope-engine"

# Some images have GCC's libraries for their own tools. Without them, only what is linked into the
# engine is left.
container=$(docker run --detach --volume "$(realpath "$archive"):/archive.tar.gz:ro" "$image" \
  bash -c "rm -f /usr/lib/*/libstdc++.so* /usr/lib/*/libgcc_s.so*
    tar -xzf /archive.tar.gz -C /tmp && cd /tmp/$folder && exec ./openscope-engine")
trap 'docker logs "$container"; docker rm --force "$container" > /dev/null' EXIT

# Sends the line $1 on its own connection, and prints the reply.
ask() {
  docker exec --env LINE="$1" "$container" timeout 20 bash -c \
    'exec 3<>/dev/tcp/127.0.0.1/5025; echo "$LINE" >&3; head -n 1 <&3'
}

for _ in {1..20}; do
  if identity=$(ask '*IDN?' 2> /dev/null); then break; fi
  sleep 0.5
done
expect "*IDN?" "${identity:-}" "OpenScope,OS-4,000001,$version"
expect "GCC libraries in the container" \
  "$(docker exec "$container" find /usr/lib -name 'libstdc++*' -o -name 'libgcc_s*' ||
    echo "a failed search")" ""
expect "*RST" "$(ask '*RST;:SYST:ERR?')" '0,"No error"'
expect "A Single" "$(ask 'SOUR1:FREQ 2000;:SINGle;*OPC?;:SYST:ERR?')" '1;0,"No error"'
frequency=$(ask 'MEAS:FREQ? CHAN1')
expect "$frequency Hz is within 1 % of 2000 Hz" \
  "$(awk -v f="$frequency" 'BEGIN { print (f > 1980 && f < 2020) ? "yes" : "no" }')" "yes"

docker kill --signal TERM "$container" > /dev/null
expect "Exit status after SIGTERM" "$(timeout 30 docker wait "$container")" 0
