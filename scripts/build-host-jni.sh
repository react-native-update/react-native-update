#!/bin/sh
# Builds librnpushy (the shared cores and cpp/android_jni, the sources of
# android/jni/Android.mk) for this machine, so the JVM unit tests
# (android/src/test) run the production Java against the production JNI code.
# Needs a JDK (JAVA_HOME) and a C/C++ compiler; no NDK.
# Flag variables must split into compiler arguments.
# shellcheck disable=SC2086
set -eu

# Intentional one-command CDPATH assignment.
# shellcheck disable=SC1007
ROOT_DIR="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
BUILD_DIR="$ROOT_DIR/.tmp/host-jni"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/include/android"

case "$(uname -s)" in
  Darwin) platform=darwin; extension=dylib ;;
  *) platform=linux; extension=so ;;
esac

# The only Android header the glue uses.
cat > "$BUILD_DIR/include/android/log.h" <<'HEADER'
#pragma once
#include <cstdio>
#define ANDROID_LOG_ERROR 6
#define __android_log_print(priority, tag, ...) \
  ((void)(priority), std::fprintf(stderr, "%s: ", tag), \
   std::fprintf(stderr, __VA_ARGS__), std::fputc('\n', stderr))
HEADER

FLAGS="-O1 -fPIC -fvisibility=hidden
  -I$BUILD_DIR/include -I$JAVA_HOME/include -I$JAVA_HOME/include/$platform"

cd "$BUILD_DIR"
# <generated:vendored-sources> (scripts/contract.ts; bun scripts/generate-contract.ts)
cc $FLAGS -c "$ROOT_DIR/android/jni/HDiffPatch/libHDiffPatch/HPatch/patch.c"
cc $FLAGS -c "$ROOT_DIR/android/jni/HDiffPatch/file_for_patch.c"
cc $FLAGS -c "$ROOT_DIR/android/jni/lzma/C/LzmaDec.c"
cc $FLAGS -c "$ROOT_DIR/android/jni/lzma/C/Lzma2Dec.c"
# </generated:vendored-sources>
cc $FLAGS -c "$ROOT_DIR"/cpp/hpatch/*.c
c++ -std=c++17 $FLAGS -shared \
  "$ROOT_DIR"/cpp/patch_core/*.cpp \
  "$ROOT_DIR"/cpp/update_flow_core/*.cpp \
  "$ROOT_DIR"/cpp/android_jni/*.cpp \
  ./*.o \
  -o "$BUILD_DIR/librnpushy.$extension"
echo "$BUILD_DIR/librnpushy.$extension"
