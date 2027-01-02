// Regression tests and benchmark for the shared production planar-audio
// Base64 decoder (native/vst3/audio-decoder.hpp).
//
// The correctness checks below call ApexVst3Host::decodePlanarAudio from that
// header -- the exact implementation host.cpp ships -- not a test-only copy.
// The old alphabet.find() decoder appears once, clearly marked, solely as the
// reference implementation for the byte-for-byte equality check and the
// old-vs-new benchmark. No timing threshold is asserted: the benchmark reports
// median/worst wall times for humans, because a hard threshold would be brittle
// across ordinary machine variation.
//
// Build and run: see the `test:native-decoder-cpp` script (Release -O2), or the
// apex-vst3-audio-decoder-test CMake target in the native build.
#include "../audio-decoder.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

int failures = 0;
int checks = 0;

void check(bool condition, const char* what) {
  ++checks;
  if (condition) {
    std::printf("  ok   %s\n", what);
  } else {
    std::printf("  FAIL %s\n", what);
    ++failures;
  }
}

uint32_t floatBits(float value) {
  uint32_t bits = 0;
  std::memcpy(&bits, &value, sizeof(bits));
  return bits;
}

bool sameBits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() &&
    (a.empty() || std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0);
}

std::vector<unsigned char> bytesFromFloats(const std::vector<float>& values) {
  std::vector<unsigned char> bytes(values.size() * sizeof(float));
  if (!bytes.empty()) std::memcpy(bytes.data(), values.data(), bytes.size());
  return bytes;
}

std::vector<unsigned char> bytesFromBits(const std::vector<uint32_t>& words) {
  std::vector<unsigned char> bytes(words.size() * sizeof(uint32_t));
  if (!bytes.empty()) std::memcpy(bytes.data(), words.data(), bytes.size());
  return bytes;
}

std::string encodeBase64(const std::vector<unsigned char>& bytes) {
  static constexpr char kAlphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  std::string out;
  out.reserve(((bytes.size() + 2) / 3) * 4);
  for (size_t i = 0; i < bytes.size(); i += 3) {
    const uint32_t b0 = bytes[i];
    const uint32_t b1 = i + 1 < bytes.size() ? bytes[i + 1] : 0;
    const uint32_t b2 = i + 2 < bytes.size() ? bytes[i + 2] : 0;
    out += kAlphabet[b0 >> 2];
    out += kAlphabet[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.size() ? kAlphabet[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.size() ? kAlphabet[b2 & 63] : '=';
  }
  return out;
}

std::vector<float> decodeProduction(const std::string& encoded, int frames) {
  return ApexVst3Host::decodePlanarAudio(encoded, frames);
}

void expectThrow(const std::string& encoded, int frames, const char* message, const char* what) {
  ++checks;
  try {
    (void)decodeProduction(encoded, frames);
    std::printf("  FAIL %s (no exception)\n", what);
    ++failures;
  } catch (const std::exception& error) {
    if (std::string(error.what()) == message) {
      std::printf("  ok   %s\n", what);
    } else {
      std::printf("  FAIL %s (got \"%s\", want \"%s\")\n", what, error.what(), message);
      ++failures;
    }
  }
}

std::string expectRoundTrip(const std::vector<float>& samples, int frames, const char* what) {
  const std::string encoded = encodeBase64(bytesFromFloats(samples));
  const std::vector<float> decoded = decodeProduction(encoded, frames);
  ++checks;
  if (decoded.size() == samples.size() && sameBits(decoded, samples)) {
    std::printf("  ok   %s\n", what);
  } else {
    std::printf("  FAIL %s\n", what);
    ++failures;
  }
  return encoded;
}

std::vector<float> make1024FrameStereo() {
  std::vector<float> samples(2048);
  for (size_t i = 0; i < samples.size(); ++i) {
    const int stepped = static_cast<int>((i * 37) % 251) - 125;
    samples[i] = static_cast<float>(stepped) / 125.0f * 0.75f;
  }
  return samples;
}

// ---- Benchmark-only reference: the pre-optimization alphabet.find() decoder.
// Identical validation and byte assembly to the former host.cpp code. It is
// never used to judge production correctness except for byte equality.
void requireReference(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}

std::vector<float> referenceDecodePlanarAudio(const std::string& encoded, int frames) {
  static const std::string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  requireReference(encoded.size() <= 180000 && encoded.size() % 4 == 0, "Invalid or oversized VST3 audio block");
  std::vector<unsigned char> bytes;
  bytes.reserve(encoded.size() / 4 * 3);
  for (size_t i = 0; i < encoded.size(); i += 4) {
    uint32_t value = 0;
    int padding = 0;
    for (int j = 0; j < 4; ++j) {
      const char c = encoded[i + j];
      if (c == '=') { ++padding; value <<= 6; }
      else {
        requireReference(padding == 0, "Invalid base64 audio padding");
        const auto digit = alphabet.find(c);
        requireReference(digit != std::string::npos, "Invalid base64 audio data");
        value = (value << 6) | static_cast<uint32_t>(digit);
      }
    }
    requireReference(padding <= 2 && (padding == 0 || i + 4 == encoded.size()), "Invalid base64 audio padding");
    bytes.push_back(static_cast<unsigned char>((value >> 16) & 255));
    if (padding < 2) bytes.push_back(static_cast<unsigned char>((value >> 8) & 255));
    if (padding < 1) bytes.push_back(static_cast<unsigned char>(value & 255));
  }
  requireReference(bytes.size() == static_cast<size_t>(frames) * 2 * sizeof(float), "VST3 audio block must contain planar stereo float32 samples");
  std::vector<float> result(frames * 2);
  std::memcpy(result.data(), bytes.data(), bytes.size());
  for (float sample : result) requireReference(std::isfinite(sample), "Non-finite VST3 input audio");
  return result;
}

struct BenchmarkResult {
  double medianMs = 0;
  double worstMs = 0;
};

template <typename Decode>
BenchmarkResult runBenchmark(Decode&& decode, const std::string& encoded, int frames,
                             int warmupIterations, int iterations, volatile uint32_t& sink) {
  for (int i = 0; i < warmupIterations; ++i) {
    const std::vector<float> out = decode(encoded, frames);
    sink ^= floatBits(out[0]) + static_cast<uint32_t>(out.size());
  }
  std::vector<double> times;
  times.reserve(static_cast<size_t>(iterations));
  for (int i = 0; i < iterations; ++i) {
    const auto start = std::chrono::steady_clock::now();
    const std::vector<float> out = decode(encoded, frames);
    const uint32_t firstBits = floatBits(out[0]);
    const auto end = std::chrono::steady_clock::now();
    sink ^= firstBits + static_cast<uint32_t>(out.size());
    times.push_back(std::chrono::duration<double, std::milli>(end - start).count());
  }
  std::sort(times.begin(), times.end());
  BenchmarkResult result;
  result.medianMs = times[times.size() / 2];
  result.worstMs = times.back();
  return result;
}

}  // namespace

int main() {
  // Finite special values, bitwise exact (including -0.0 and subnormals).
  const std::vector<float> specials = {
    0.0f, -0.0f, 1.5f, -2.25f,
    std::numeric_limits<float>::denorm_min(), -std::numeric_limits<float>::denorm_min(),
    std::numeric_limits<float>::min(), std::numeric_limits<float>::max(),
  };
  expectRoundTrip(specials, 4, "positive/negative/zero/subnormal finite values decode bitwise-exact");

  // Normal 1024-frame stereo block.
  const std::vector<float> block1024 = make1024FrameStereo();
  const std::string encoded1024 = encodeBase64(bytesFromFloats(block1024));
  const std::vector<float> decoded1024 = decodeProduction(encoded1024, 1024);
  check(decoded1024.size() == 2048 && sameBits(decoded1024, block1024),
        "normal 1024-frame stereo block decodes bitwise-exact");

  // Padding supported by the existing contract: 8 bytes -> one '=', 16 -> two, 24 -> none.
  const std::string pad1 = expectRoundTrip({0.25f, -0.25f}, 1, "one-padding final quad (8 bytes) round-trips");
  const std::string pad2 = expectRoundTrip({0.25f, -0.25f, 0.5f, -0.5f}, 2, "two-padding final quad (16 bytes) round-trips");
  const std::string pad0 = expectRoundTrip({0.25f, -0.25f, 0.5f, -0.5f, 0.75f, -0.75f}, 3, "no-padding block (24 bytes) round-trips");
  check(pad1.size() >= 2 && pad1.compare(pad1.size() - 1, 1, "=") == 0 && pad1[pad1.size() - 2] != '=',
        "8-byte block uses exactly one pad character");
  check(pad2.size() >= 2 && pad2.compare(pad2.size() - 2, 2, "==") == 0,
        "16-byte block uses exactly two pad characters");
  check(pad0.find('=') == std::string::npos, "24-byte block uses no pad characters");

  // Invalid Base64 characters (including URL-safe substitutions the standard
  // alphabet never accepted, whitespace, and a non-ASCII byte).
  {
    std::string mutated = pad0;
    mutated[0] = '-';
    expectThrow(mutated, 3, "Invalid base64 audio data", "rejects '-' (not in standard alphabet)");
    mutated = pad0;
    mutated[1] = '_';
    expectThrow(mutated, 3, "Invalid base64 audio data", "rejects '_' (not in standard alphabet)");
    mutated = pad0;
    mutated[2] = '!';
    expectThrow(mutated, 3, "Invalid base64 audio data", "rejects '!'");
    mutated = pad0;
    mutated[3] = '\n';
    expectThrow(mutated, 3, "Invalid base64 audio data", "rejects newline");
    mutated = pad0;
    mutated[0] = static_cast<char>(0x80);
    expectThrow(mutated, 3, "Invalid base64 audio data", "rejects non-ASCII byte 0x80");
  }

  // Invalid padding placement and count.
  expectThrow("AB==AAAA", 2, "Invalid base64 audio padding", "rejects padding in a non-final quad");
  expectThrow("A===", 1, "Invalid base64 audio padding", "rejects three padding characters");
  expectThrow("====", 1, "Invalid base64 audio padding", "rejects four padding characters");
  expectThrow("AB=C", 1, "Invalid base64 audio padding", "rejects data after padding in a quad");
  expectThrow("=AAA", 1, "Invalid base64 audio padding", "rejects leading padding before data");

  // Incorrect decoded byte counts.
  expectThrow(encodeBase64(bytesFromFloats({0.5f, -0.5f})), 2,
              "VST3 audio block must contain planar stereo float32 samples",
              "rejects 8 decoded bytes for 2 claimed frames");
  expectThrow(encodeBase64(bytesFromFloats({0.5f, -0.5f, 0.25f, -0.25f})), 1,
              "VST3 audio block must contain planar stereo float32 samples",
              "rejects 16 decoded bytes for 1 claimed frame");
  expectThrow("", 1, "VST3 audio block must contain planar stereo float32 samples",
              "rejects empty encoding for 1 claimed frame");

  // Existing size limits: >180000 chars or length not a multiple of four.
  expectThrow(std::string(180004, 'A'), 1, "Invalid or oversized VST3 audio block",
              "rejects encoding longer than 180000 characters");
  expectThrow(pad0 + "A", 3, "Invalid or oversized VST3 audio block",
              "rejects encoding length not a multiple of four");
  {
    const std::vector<float> boundary = decodeProduction(std::string(180000, 'A'), 16875);
    check(boundary.size() == 33750 && boundary[0] == 0.0f && boundary.back() == 0.0f,
          "accepts the exact 180000-character limit (16875 stereo frames of zero bytes)");
  }

  // Non-finite samples carried in otherwise well-formed blocks.
  expectThrow(encodeBase64(bytesFromBits({0x7fc00000u, 0u})), 1, "Non-finite VST3 input audio",
              "rejects quiet NaN sample");
  expectThrow(encodeBase64(bytesFromBits({0u, 0x7f800000u})), 1, "Non-finite VST3 input audio",
              "rejects +infinity sample");
  expectThrow(encodeBase64(bytesFromBits({0xff800000u, 0u})), 1, "Non-finite VST3 input audio",
              "rejects -infinity sample");

  // Byte-for-byte equality plus the repeatable old-vs-new benchmark on a
  // representative 1024-frame stereo block. Warm-up runs are untimed; timed
  // iterations are odd so the median is an observed sample. No speed threshold
  // is asserted.
  const std::vector<float> reference = referenceDecodePlanarAudio(encoded1024, 1024);
  check(sameBits(reference, block1024) && sameBits(decoded1024, reference),
        "production lookup decoder is byte-for-byte equal to the reference decoder");
  volatile uint32_t sink = 0;
  constexpr int kWarmup = 200;
  constexpr int kIterations = 2001;
  const BenchmarkResult oldBench = runBenchmark(referenceDecodePlanarAudio, encoded1024, 1024, kWarmup, kIterations, sink);
  const BenchmarkResult newBench = runBenchmark(decodeProduction, encoded1024, 1024, kWarmup, kIterations, sink);
  std::printf("benchmark warmup_iterations=%d timed_iterations=%d block_frames=1024\n", kWarmup, kIterations);
  std::printf("benchmark old_alphabet_find median_ms=%.6f worst_ms=%.6f\n", oldBench.medianMs, oldBench.worstMs);
  std::printf("benchmark production_lookup median_ms=%.6f worst_ms=%.6f\n", newBench.medianMs, newBench.worstMs);
  std::printf("benchmark byte_for_byte_equal=%s sink=0x%08x\n",
              sameBits(reference, decoded1024) ? "yes" : "no", static_cast<unsigned>(sink));
  check(sameBits(reference, decoded1024), "benchmark decoders remain byte-for-byte equal");

  if (failures == 0) {
    std::printf("audio-decoder checks passed (%d checks)\n", checks);
    return 0;
  }
  std::printf("audio-decoder checks FAILED (%d of %d)\n", failures, checks);
  return 1;
}
