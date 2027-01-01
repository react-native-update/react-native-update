#pragma once

#include <cstdint>
#include <string>

// Hermes refuses bytecode of any other version than its own, so a downloaded
// bundle compiled for another React Native crashes at launch. The engine's
// version is not readable from here, but the bundle embedded in the binary
// was compiled for it: a downloaded bundle whose bytecode version differs
// from the embedded one is never loaded.
//
// Only two versions that were both read count as a mismatch. Version 0 means
// unknown (no file, no Hermes bytecode, a debug build, a custom bundle name)
// and never refuses anything.
//
// The refused versions are kept per binary as one JSON object,
// {"<hash>": "<detail>"}: the detail ("hbc 96 != 99") until JS took over its
// reporting, "" afterwards. Text that is not such an object reads as empty.

// Keep the core internal to whichever binary links it (see podspec Core).
#pragma GCC visibility push(hidden)

namespace pushy {
namespace bytecode {

// The file's bytecode version; 0 when unknown. Reads the header only.
uint32_t VersionOfFile(const std::string& path);

// "hbc <bundle> != <embedded>" when bundle_path cannot run on a binary whose
// embedded bundle has embedded_version, "" otherwise.
std::string Mismatch(const std::string& bundle_path, uint32_t embedded_version);

// `refused` with hash added. A hash already in it keeps its entry, so it is
// reported once.
std::string AddRefused(const std::string& refused, const std::string& hash,
                       const std::string& detail);

// Whether hash is in `refused`.
bool IsRefused(const std::string& refused, const std::string& hash);

// `refused` once JS reports hash: its detail is gone, the refusal stays.
std::string MarkReported(const std::string& refused, const std::string& hash);

}  // namespace bytecode
}  // namespace pushy

#pragma GCC visibility pop
