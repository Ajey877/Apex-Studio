// Shared production Base64 decoder for planar stereo float32 VST3 audio blocks.
//
// Header-only so the helper (host.cpp) and the decoder regression test
// (tests/audio-decoder.test.cpp) call the exact same implementation, following
// the precedent of process-timings.hpp and protocol-channel.hpp.
//
// This is a performance-only change to the previous host.cpp decoder: the
// per-character alphabet.find(c) linear search is replaced by a precomputed
// constexpr lookup table indexed by unsigned byte. Padding rules, validation
// conditions and messages, size/frame limits, decoded byte order, and the
// sample-finiteness check are preserved exactly; the wire format is unchanged.
#pragma once

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

namespace ApexVst3Host {

namespace audio_decoder_detail {

// Explicit sentinel for bytes outside the standard Base64 alphabet. '=' is
// handled by the padding branch before lookup (as before), so it also maps to
// the sentinel here and is never decoded as a digit.
inline constexpr unsigned char kInvalidBase64Value = 0xFF;

constexpr std::array<unsigned char, 256> makeBase64LookupTable() {
  std::array<unsigned char, 256> table{};
  for (std::size_t i = 0; i < table.size(); ++i) table[i] = kInvalidBase64Value;
  for (unsigned char c = 'A'; c <= 'Z'; ++c) table[c] = static_cast<unsigned char>(c - 'A');
  for (unsigned char c = 'a'; c <= 'z'; ++c) table[c] = static_cast<unsigned char>(c - 'a' + 26);
  for (unsigned char c = '0'; c <= '9'; ++c) table[c] = static_cast<unsigned char>(c - '0' + 52);
  table[static_cast<unsigned char>('+')] = 62;
  table[static_cast<unsigned char>('/')] = 63;
  return table;
}

inline constexpr std::array<unsigned char, 256> kBase64Values = makeBase64LookupTable();

inline void require(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}

}  // namespace audio_decoder_detail

inline std::vector<float> decodePlanarAudio(const std::string& encoded, int frames) {
  using namespace audio_decoder_detail;
  require(encoded.size() <= 180000 && encoded.size() % 4 == 0, "Invalid or oversized VST3 audio block");
  std::vector<unsigned char> bytes;
  bytes.reserve(encoded.size() / 4 * 3);
  for (size_t i = 0; i < encoded.size(); i += 4) {
    uint32_t value = 0;
    int padding = 0;
    for (int j = 0; j < 4; ++j) {
      const char c = encoded[i + j];
      if (c == '=') { ++padding; value <<= 6; }
      else {
        require(padding == 0, "Invalid base64 audio padding");
        const unsigned char digit = kBase64Values[static_cast<unsigned char>(c)];
        require(digit != kInvalidBase64Value, "Invalid base64 audio data");
        value = (value << 6) | static_cast<uint32_t>(digit);
      }
    }
    require(padding <= 2 && (padding == 0 || i + 4 == encoded.size()), "Invalid base64 audio padding");
    bytes.push_back(static_cast<unsigned char>((value >> 16) & 255));
    if (padding < 2) bytes.push_back(static_cast<unsigned char>((value >> 8) & 255));
    if (padding < 1) bytes.push_back(static_cast<unsigned char>(value & 255));
  }
  require(bytes.size() == static_cast<size_t>(frames) * 2 * sizeof(float), "VST3 audio block must contain planar stereo float32 samples");
  std::vector<float> result(frames * 2);
  std::memcpy(result.data(), bytes.data(), bytes.size());
  for (float sample : result) require(std::isfinite(sample), "Non-finite VST3 input audio");
  return result;
}

}  // namespace ApexVst3Host
