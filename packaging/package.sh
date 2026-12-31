#!/usr/bin/env bash
# Packs the engine of the `release` preset for download. Writes
# openscope-engine-v<version>-linux-<arch>.tar.gz to the current directory: one folder with the
# binary, LICENSE, THIRD-PARTY-LICENSES.txt and README.txt. Fails when the binary needs more of the
# system than README.txt says. The Release build workflow runs it, from the repository's root.
set -euo pipefail

glibc=2.38 # The lowest glibc that can start the engine; README.txt states it.

engine=build/release/src/openscope-engine
vcpkg=$(echo build/release/vcpkg_installed/*-linux)
version=$(sed -n 's/^CMAKE_PROJECT_VERSION:STATIC=//p' build/release/CMakeCache.txt)
arch=$(uname -m)
arch=${arch/aarch64/arm64}
folder=openscope-engine-v$version-linux-$arch

fail() {
  echo "::error::$1" >&2
  exit 1
}

needed=$(readelf --dynamic "$engine" | sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p')
if grep -vE '^(libc|libm)\.so\.6$|^ld-linux-' <<< "$needed"; then
  fail "The engine needs a library that is not part of glibc."
fi
newest=$(objdump --dynamic-syms "$engine" | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -n 1)
if [ "$newest" != "GLIBC_$glibc" ]; then
  fail "The engine needs $newest, not GLIBC_$glibc: correct packaging/package.sh."
fi

# Prints a heading, then its standard input, which must not be empty.
section() {
  printf '\n%s\n%s\n%s\n\n' "${1//?/=}" "$1" "${1//?/=}"
  grep --text '' || fail "No text for $1."
}

# Prints the comment in file $2 from the line that matches $1 to its end, without the ` * `.
notice() {
  sed -n "\\|$1|,\\|\\*/|{ s| *\\*/||; s|^ \\* \\{0,1\\}||; p; }" "$2"
}

licenses() {
  echo "The licenses of the code linked into openscope-engine, besides OpenScope's own (LICENSE)."

  # What vcpkg installed, except the test framework and vcpkg's own build scripts, which are not
  # linked in. The Boost packages share one text.
  local text package
  for text in "$vcpkg"/share/*/copyright; do
    package=$(basename "$(dirname "$text")")
    case $package in
      gtest | vcpkg-*) ;;
      boost-*) cmp "$text" "$vcpkg/share/boost-asio/copyright" >&2 ;;
      *) section "$package" < "$text" ;;
    esac
  done
  grep -rhoE 'SPDX-FileCopyrightText: .*' "$vcpkg/include/nlohmann" | sort -u |
    section "nlohmann-json: the copyright lines in its files, all under the MIT license above"
  section "Boost" < "$vcpkg/share/boost-asio/copyright"
  local beast=$vcpkg/include/boost/beast
  notice 'Copyright (C) .* Jean-loup' "$beast/zlib/detail/deflate_stream.hpp" |
    section "zlib, which the deflate code of Boost.Beast is derived from"
  notice 'Copyright (C) .* Nyffenegger' "$beast/core/detail/base64.ipp" |
    section "The base64 code that Boost.Beast's is derived from"
  notice 'Copyright (c) .* Orson Peters' "$beast/core/detail/chacha.hpp" |
    section "The ChaCha code that Boost.Beast's is derived from"

  # libstdc++ and libgcc. Debian's file has the GCC Runtime Library Exception, which lets a program
  # be linked with them under its own license, and names the GPL without its text.
  section "GCC's runtime libraries, libstdc++ and libgcc" < /usr/share/doc/gcc-14-base/copyright
  section "GNU General Public License, version 3" < /usr/share/common-licenses/GPL-3
  # The years in this header cover those in libstdc++'s other headers.
  notice 'Copyright (c) 1994' /usr/include/c++/14/bits/stl_function.h |
    section "The Standard Template Library, which libstdc++ is derived from"
  # Debian's file leaves this one out; the text is from fast_float.h in GCC's source.
  section "fast_float, in libstdc++" < packaging/fast_float-LICENSE.txt
}

rm -rf "$folder"
mkdir "$folder"
# Stripped: a release build has no debug information, so all this drops is the names of functions.
strip -o "$folder/openscope-engine" "$engine"
cp LICENSE "$folder/"
licenses > "$folder/THIRD-PARTY-LICENSES.txt"
sed "s/@VERSION@/$version/; s/@ARCH@/$arch/; s/@GLIBC@/$glibc/; s/@COMMIT@/$(git rev-parse HEAD)/" \
  packaging/README.txt > "$folder/README.txt"

# The same input gives the same archive: no build time, and no owner from the build machine.
tar --create --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$(git log -1 --format=%ct)" \
  "$folder" | gzip --no-name --best > "$folder.tar.gz"

stat --printf '%n: %s bytes\n' "$folder.tar.gz" "$folder/openscope-engine" "$engine"
echo "Needs $newest and ${needed//$'\n'/, }"
