// JNI glue of BytecodeCheck.java over the shared bytecode version check
// (cpp/patch_core/bytecode_check.h).
#include <jni.h>

#include <string>

#include "jni_natives.h"
#include "jni_util.h"
#include "../patch_core/bytecode_check.h"
#include "../patch_core/hbc_transform.h"

namespace {

using pushy::jni_util::GuardJni;
using pushy::jni_util::JByteArrayToString;
using pushy::jni_util::JStringToString;
using pushy::jni_util::ToJString;

constexpr const char* kFailure =
    "Unexpected native exception while checking a bundle's bytecode version";

}  // namespace

// The embedded bundle is an APK asset, so Java reads its first bytes.
jint pushy::jni_natives::BytecodeVersionOf(
    JNIEnv* env, jclass, jbyteArray header) {
  return GuardJni(env, kFailure, [&] {
    const std::string bytes = JByteArrayToString(env, header);
    return static_cast<jint>(pushy::hbc::BytecodeVersion(
        reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size()));
  });
}

jstring pushy::jni_natives::BytecodeMismatch(
    JNIEnv* env, jclass, jstring bundle_path, jint embedded_version) {
  return GuardJni(env, kFailure, [&]() -> jstring {
    const std::string detail = pushy::bytecode::Mismatch(
        JStringToString(env, bundle_path),
        static_cast<uint32_t>(embedded_version));
    return detail.empty() ? nullptr : ToJString(env, detail);
  });
}

jstring pushy::jni_natives::BytecodeAddRefused(
    JNIEnv* env, jclass, jstring refused, jstring hash, jstring detail) {
  return GuardJni(env, kFailure, [&] {
    return ToJString(env, pushy::bytecode::AddRefused(
                              JStringToString(env, refused),
                              JStringToString(env, hash),
                              JStringToString(env, detail)));
  });
}

jboolean pushy::jni_natives::BytecodeIsRefused(
    JNIEnv* env, jclass, jstring refused, jstring hash) {
  return GuardJni(env, kFailure, [&]() -> jboolean {
    return pushy::bytecode::IsRefused(JStringToString(env, refused),
                                      JStringToString(env, hash))
               ? JNI_TRUE
               : JNI_FALSE;
  });
}

jstring pushy::jni_natives::BytecodeMarkReported(
    JNIEnv* env, jclass, jstring refused, jstring hash) {
  return GuardJni(env, kFailure, [&] {
    return ToJString(env, pushy::bytecode::MarkReported(
                              JStringToString(env, refused),
                              JStringToString(env, hash)));
  });
}
