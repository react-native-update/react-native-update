// JNI surface of the slow-mirror decision (cpp/patch_core/slow_transfer.h) for
// SlowTransfer.java. A null return means the core threw (memory ran out): the
// caller stops watching and the transfer goes on.
#include <jni.h>

#include "jni_natives.h"

#include <string>

#include "jni_util.h"
#include "../patch_core/slow_transfer.h"

using pushy::jni_util::JStringToString;
using pushy::jni_util::ToJString;

jstring pushy::jni_natives::SlowTransferStep(JNIEnv* env, jclass, jstring policy,
                                             jstring state, jlong now_ms, jlong on_disk,
                                             jlong received, jlong total) {
  try {
    return ToJString(env, pushy::slow::StepJson(
                              JStringToString(env, policy), JStringToString(env, state),
                              static_cast<double>(now_ms), static_cast<double>(on_disk),
                              static_cast<double>(received), static_cast<double>(total)));
  } catch (...) {
    return nullptr;
  }
}
