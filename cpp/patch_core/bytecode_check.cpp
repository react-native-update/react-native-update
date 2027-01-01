#include "bytecode_check.h"

#include <cstdio>

#include "../update_flow_core/flow_json.h"
#include "hbc_transform.h"

namespace pushy {
namespace bytecode {

namespace {

flowjson::Value ParseRefused(const std::string& refused) {
  bool ok = false;
  flowjson::Value parsed = flowjson::Parse(refused, &ok);
  return ok && parsed.IsObject() ? parsed : flowjson::Value::Object();
}

}  // namespace

uint32_t VersionOfFile(const std::string& path) {
  std::FILE* file = std::fopen(path.c_str(), "rb");
  if (file == nullptr) {
    return 0;
  }
  uint8_t header[hbc::kVersionedHeaderSize];
  const size_t read = std::fread(header, 1, sizeof(header), file);
  std::fclose(file);
  return hbc::BytecodeVersion(header, read);
}

std::string Mismatch(const std::string& bundle_path,
                     uint32_t embedded_version) {
  if (embedded_version == 0) {
    return std::string();
  }
  const uint32_t version = VersionOfFile(bundle_path);
  if (version == 0 || version == embedded_version) {
    return std::string();
  }
  return "hbc " + std::to_string(version) +
         " != " + std::to_string(embedded_version);
}

std::string AddRefused(const std::string& refused, const std::string& hash,
                       const std::string& detail) {
  flowjson::Value entries = ParseRefused(refused);
  if (!hash.empty() && entries.Get(hash).IsUndefined()) {
    entries.Set(hash, flowjson::Value::String(detail));
  }
  return flowjson::Stringify(entries);
}

bool IsRefused(const std::string& refused, const std::string& hash) {
  return !hash.empty() && !ParseRefused(refused).Get(hash).IsUndefined();
}

std::string MarkReported(const std::string& refused, const std::string& hash) {
  flowjson::Value entries = ParseRefused(refused);
  if (!entries.Get(hash).IsUndefined()) {
    entries.Set(hash, flowjson::Value::String(std::string()));
  }
  return flowjson::Stringify(entries);
}

}  // namespace bytecode
}  // namespace pushy
