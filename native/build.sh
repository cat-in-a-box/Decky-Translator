#!/bin/sh
# Builds bin/dt-pw-capture in an Arch container (SteamOS is Arch-based).
# Run from the repo root: sh native/build.sh
set -e
docker run --rm -v "$(pwd):/work" archlinux:latest bash -c "
  pacman -Sy --noconfirm --needed gcc pkgconf pipewire >/dev/null &&
  mkdir -p /work/bin &&
  gcc -O2 -Wall -std=gnu17 -o /work/bin/dt-pw-capture /work/native/src/dt-pw-capture.c \
    \$(pkg-config --cflags --libs libpipewire-0.3) -lm &&
  objdump -T /work/bin/dt-pw-capture | grep -o 'GLIBC_[0-9.]*' | sort -Vu | tail -3 &&
  if objdump -T /work/bin/dt-pw-capture | grep -q 'GLIBC_2\.3[5-9]\|GLIBC_2\.[4-9][0-9]'; then
    echo 'BUILD-FAILED: binary needs glibc newer than 2.34'; exit 1;
  fi &&
  echo BUILD-OK
"
