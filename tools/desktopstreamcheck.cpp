// Has a simulated sound device take sound from a DesktopOutputStream, and
// prints what it was given, for scenarios/test_desktop_audio_stream.py.
//
//   desktopstreamcheck QUEUED BLOCK...
//
// QUEUED frames are in the stream's queue, numbered from 0.  Each BLOCK is
// FRAMES[:MS]: the device takes FRAMES, heard MS later (or, negative, sooner)
// than right behind the block before.  "+N" queues N frames more.  Prints one
// line for each unbroken piece: "sound FIRST COUNT" or "silence COUNT".
//
// Built with -fno-access-control: what is played is all it looks at, but only
// fppd's mixer and its worker get to drive a stream.
#include "mediaoutput/DesktopOutputStream.h"

#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

// libfpp takes these from the program.
std::atomic_int runMainFPPDLoop{ 1 };
std::atomic_int fppdStopSignalsReady{ 0 };

// There is no device: the blocks below are what one would take.
std::string DesktopSinkDevice() {
    return "";
}
std::unique_ptr<DesktopAudioDevice> DesktopAudioDevice::Open(const std::string&, RenderFn, void*, std::string*) {
    return nullptr;
}
std::string DesktopAudioDevice::FromSavedId(const std::string&) {
    return "";
}
std::string DesktopAudioDevice::DefaultId() {
    return "";
}
void DesktopAudioDevice::Watch(void (*)()) {
}

int main(int argc, char** argv) {
    if (argc < 3) {
        fprintf(stderr, "desktopstreamcheck QUEUED FRAMES[:MS]|+FRAMES...\n");
        return 2;
    }
    auto* stream = new DesktopOutputStream(1);
    int queued = 0;
    auto feed = [&](int frames) {
        std::vector<float> data(2 * (size_t)frames);
        for (int i = 0; i < frames; i++, queued++) {
            data[2 * i] = data[2 * i + 1] = queued + 1;  // 0 is silence
        }
        stream->WriteQueueLocked(data.data(), frames);
    };
    {
        std::unique_lock<std::mutex> lock(stream->m_lock);
        stream->PrepareQueueLocked(DesktopAudioMixer::RATE);
        stream->m_streamOpen = true;
        feed(atoi(argv[1]));
    }
    std::vector<float> played;
    double heard = 1e9;  // ns
    for (int a = 2; a < argc; a++) {
        if (argv[a][0] == '+') {
            std::unique_lock<std::mutex> lock(stream->m_lock);
            feed(atoi(argv[a] + 1));
            continue;
        }
        uint32_t frames = atoi(argv[a]);
        if (const char* shift = strchr(argv[a], ':')) {
            heard += atof(shift + 1) * 1e6;
        }
        std::vector<float> block(2 * (size_t)frames, -1.0f);
        stream->MixPull(block.data(), frames, (int64_t)heard, (int64_t)heard);
        heard += frames * 1e9 / DesktopAudioMixer::RATE;
        for (uint32_t i = 0; i < frames; i++) {
            if (block[2 * i] != block[2 * i + 1]) {
                fprintf(stderr, "left and right differ in block %d\n", a - 1);
                return 1;
            }
            played.push_back(block[2 * i]);
        }
    }
    for (size_t i = 0; i < played.size();) {
        size_t j = i + 1;
        while (j < played.size() && (played[i] == 0 ? played[j] == 0 : played[j] == played[j - 1] + 1)) {
            j++;
        }
        if (played[i] == 0) {
            printf("silence %zu\n", j - i);
        } else {
            printf("sound %d %zu\n", (int)played[i] - 1, j - i);
        }
        i = j;
    }
    fflush(stdout);
    _Exit(0);  // the stream is never freed in fppd either
}
