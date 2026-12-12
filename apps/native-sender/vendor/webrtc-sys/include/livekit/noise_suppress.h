#pragma once

#include <memory>

namespace webrtc {
class CustomProcessing;
}

namespace livekit_ffi {

// Capture post-processor. Echo cancellation still runs inside WebRTC;
// this stage sees the mic after that and can replace the built-in suppressor.
std::unique_ptr<webrtc::CustomProcessing> create_noise_suppression();

// Render pre-processor. It sees what WebRTC is about to play, before the echo
// canceller takes it as the far end, and what it writes is what is played.
// The app adds the direct-path desktop audio here so the echo canceller
// knows that sound and removes it from the microphone.
std::unique_ptr<webrtc::CustomProcessing> create_render_mix();

}  // namespace livekit_ffi

// `channels` is planar, one pointer per channel. Samples are float in the
// 16-bit range, -32768 to 32767.
using DcmaxNoiseFn = void (*)(float* const* channels, int sample_rate, int num_channels, int num_frames);

extern "C" void dcmax_set_noise_processor(DcmaxNoiseFn fn);

// Called for every 10 ms WebRTC plays, with the same layout as above.
extern "C" void dcmax_set_render_processor(DcmaxNoiseFn fn);
