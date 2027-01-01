// A native (C++) plugin for test_multisync_plugins.py, built against the tree
// under test, that drives MultiSync the way a plugin does:
//
//   "MultiSync Test Plugin Data <len>"  SendPluginData() with len bytes of 'P'
//   "MultiSync Test Plugin Churn <n>"   a thread of its own adds and removes a
//                                       MultiSyncPlugin n times, as a plugin
//                                       registering on its own thread does
//   "MultiSync Test Plugin Churned"     "done <n>" once that thread has
//                                       finished, n being how many sync packets
//                                       the hooks it added were handed; "running"
//                                       before
//   "MultiSync Test Plugin Timecode"    registers a hook that, for every media
//                                       and sequence sync packet, asks the
//                                       playlist for its position, as a
//                                       timecode plugin (fpp-ArtNetAdv,
//                                       fpp-smpte) does; for media it asks for
//                                       the playlist's info too
//   "MultiSync Test Plugin Timecodes"   "<media calls> <last position in ms>
//                                       <sequence calls> <info calls>"
//   "MultiSync Test Plugin Remove Slow" registers a hook whose sequence sync
//                                       call takes 1 s, waits until the output
//                                       thread is inside it and removes it, as
//                                       an unload does before it deletes the
//                                       plugin: "ended", or "inside" if the
//                                       call was still running when
//                                       removeMultiSyncPlugin() returned
//   "MultiSync Test Plugin Remove Self" registers a hook that removes itself
//                                       from its own sequence sync call:
//                                       "<calls> <ms the removal took>"

#include <atomic>
#include <chrono>
#include <cstdlib>
#include <functional>
#include <string>
#include <thread>
#include <vector>

#include "MultiSync.h"
#include "Plugin.h"
#include "commands/Commands.h"
#include "playlist/Playlist.h"

#ifdef FPP_PLUGIN_SUPPORTS_UNLOAD
FPP_PLUGIN_SUPPORTS_UNLOAD()
#endif

class FnCommand : public Command {
public:
    FnCommand(const std::string& n, std::function<std::string(const std::vector<std::string>&)> f) :
        Command(n), fn(f) {}
    std::unique_ptr<Command::Result> run(const std::vector<std::string>& args) override {
        return std::make_unique<Command::Result>(fn(args));
    }
    std::function<std::string(const std::vector<std::string>&)> fn;
};

// Never freed: before removeMultiSyncPlugin() waited, a sender could still hold
// it in a copy of the list after it was removed.
static std::atomic<int> churnSyncs{ 0 };
class ChurnSyncPlugin : public MultiSyncPlugin {
public:
    void SendSeqSyncPacket(const std::string& filename, int frames, float seconds) override {
        churnSyncs++;
    }
};
static ChurnSyncPlugin* churnPlugins[8];

// What fpp-ArtNetAdv and fpp-smpte do for their timecode: the media sync hook
// is called on the main loop, from inside the media output's Process(), the
// sequence one on the channel output thread, and both ask the playlist where
// it is.  The media hook also asks for the playlist's info, as a plugin
// reporting status from its hook would.
static std::atomic<int> timecodeCalls{ 0 };
static std::atomic<uint64_t> timecodeLastMS{ 0 };
static std::atomic<int> timecodeSeqCalls{ 0 };
static std::atomic<int> timecodeInfoCalls{ 0 };
class TimecodePlugin : public MultiSyncPlugin {
public:
    void SendMediaSyncPacket(const std::string& filename, float seconds) override {
        int pos = 0;
        uint64_t posms = 0;
        timecodeLastMS = playlist->GetCurrentPosInMS(pos, posms, false);
        timecodeCalls++;
        Json::Value info = playlist->GetInfo();
        if (info.isObject()) {
            timecodeInfoCalls++;
        }
    }
    void SendSeqSyncPacket(const std::string& filename, int frames, float seconds) override {
        int pos = 0;
        uint64_t posms = 0;
        playlist->GetCurrentPosInMS(pos, posms, false);
        timecodeSeqCalls++;
    }
};
static TimecodePlugin* timecodePlugin = nullptr;

// Never freed, so that a removal which doesn't wait fails the test's assertion
// rather than crashing.
static std::atomic<bool> slowInside{ false };
class SlowSyncPlugin : public MultiSyncPlugin {
public:
    void SendSeqSyncPacket(const std::string& filename, int frames, float seconds) override {
        slowInside = true;
        std::this_thread::sleep_for(std::chrono::seconds(1));
        slowInside = false;
    }
};
static std::atomic<int> selfCalls{ 0 };
static std::atomic<int> selfRemoveMS{ -1 };
class SelfRemovingPlugin : public MultiSyncPlugin {
public:
    void SendSeqSyncPacket(const std::string& filename, int frames, float seconds) override {
        selfCalls++;
        auto start = std::chrono::steady_clock::now();
        MultiSync::INSTANCE.removeMultiSyncPlugin(this);
        selfRemoveMS = (int)std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::steady_clock::now() - start)
                           .count();
    }
};
// Up to 5 s for the show's next sync packet to get there.
static bool waitUntil(const std::function<bool()>& cond) {
    for (int i = 0; i < 5000 && !cond(); i++) {
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    return cond();
}

// Logs what MultiSync hands a plugin when it receives control packets (a
// remote), one line each, to $MS_RECV_LOG: test_multisync_plugins.py.  And the
// stops a player hands it to send: test_multisync_stop.py.
class RecvLogPlugin : public MultiSyncPlugin {
public:
    void log(const std::string& line) {
        const char* path = std::getenv("MS_RECV_LOG");
        if (!path) {
            return;
        }
        FILE* f = fopen(path, "a");
        if (f) {
            fprintf(f, "%s\n", line.c_str());
            fclose(f);
        }
    }
    void SendSeqSyncStopPacket(const std::string& n) override { log("send seqstop " + n); }
    void SendMediaSyncStopPacket(const std::string& n) override { log("send mediastop " + n); }
    void ReceivedSeqOpenPacket(const std::string& n) override { log("seqopen " + n); }
    void ReceivedSeqSyncStartPacket(const std::string& n) override { log("seqstart " + n); }
    void ReceivedSeqSyncStopPacket(const std::string& n) override { log("seqstop " + n); }
    void ReceivedSeqSyncPacket(const std::string& n, int frames, float seconds) override {
        log("seqsync " + n + " " + std::to_string(frames));
    }
    void ReceivedMediaOpenPacket(const std::string& n) override { log("mediaopen " + n); }
    void ReceivedMediaSyncStartPacket(const std::string& n) override { log("mediastart " + n); }
    void ReceivedMediaSyncStopPacket(const std::string& n) override { log("mediastop " + n); }
    void ReceivedMediaSyncPacket(const std::string& n, float seconds) override { log("mediasync " + n); }
    void ReceivedBlankingDataPacket(void) override { log("blanking"); }
    void ReceivedPluginData(const std::string& name, const uint8_t* data, int len) override {
        log("plugindata " + name + " " + std::to_string(len) + " " + std::string((const char*)data, len > 0 ? 1 : 0));
    }
    void ReceivedFPPCommandPacket(const std::string& cmd, const std::vector<std::string>& args) override {
        std::string l = "command " + cmd;
        for (auto& a : args) {
            l += " " + a;
        }
        log(l);
    }
};
static RecvLogPlugin* recvPlugin = nullptr;

class MultiSyncTestPlugin : public FPPPlugins::Plugin {
public:
    MultiSyncTestPlugin() :
        FPPPlugins::Plugin(PLUGIN_NAME),
        data("MultiSync Test Plugin Data", [](const std::vector<std::string>& args) {
            int len = args.empty() ? 16 : std::atoi(args[0].c_str());
            std::vector<uint8_t> buf(len > 0 ? len : 1, 'P');
            MultiSync::INSTANCE.SendPluginData(PLUGIN_NAME, buf.data(), len);
            return std::string("sent");
        }),
        churn("MultiSync Test Plugin Churn", [this](const std::vector<std::string>& args) {
            int n = args.empty() ? 1000 : std::atoi(args[0].c_str());
            if (churner.joinable()) {
                churner.join();
            }
            churned = false;
            churner = std::thread([this, n]() {
                for (int i = 0; i < n; i++) {
                    // Several at once, so the list's storage is reallocated.
                    for (auto* p : churnPlugins) {
                        MultiSync::INSTANCE.addMultiSyncPlugin(p);
                    }
                    // Registered for about half the time, so the output
                    // thread's walks see them.
                    std::this_thread::sleep_for(std::chrono::microseconds(500));
                    for (auto* p : churnPlugins) {
                        MultiSync::INSTANCE.removeMultiSyncPlugin(p);
                    }
                    std::this_thread::sleep_for(std::chrono::microseconds(500));
                }
                churned = true;
            });
            return std::string("started");
        }),
        done("MultiSync Test Plugin Churned", [this](const std::vector<std::string>&) {
            return churned ? "done " + std::to_string(churnSyncs.load()) : std::string("running");
        }),
        timecode("MultiSync Test Plugin Timecode", [](const std::vector<std::string>&) {
            if (!timecodePlugin) {
                timecodePlugin = new TimecodePlugin();
                MultiSync::INSTANCE.addMultiSyncPlugin(timecodePlugin);
            }
            return std::string("registered");
        }),
        timecodes("MultiSync Test Plugin Timecodes", [](const std::vector<std::string>&) {
            return std::to_string(timecodeCalls.load()) + " " + std::to_string(timecodeLastMS.load()) + " " +
                   std::to_string(timecodeSeqCalls.load()) + " " + std::to_string(timecodeInfoCalls.load());
        }),
        removeSlow("MultiSync Test Plugin Remove Slow", [](const std::vector<std::string>&) {
            auto* p = new SlowSyncPlugin();
            MultiSync::INSTANCE.addMultiSyncPlugin(p);
            bool entered = waitUntil([]() { return slowInside.load(); });
            MultiSync::INSTANCE.removeMultiSyncPlugin(p);
            return std::string(!entered ? "never called" : slowInside ? "inside" : "ended");
        }),
        removeSelf("MultiSync Test Plugin Remove Self", [](const std::vector<std::string>&) {
            MultiSync::INSTANCE.addMultiSyncPlugin(new SelfRemovingPlugin());
            waitUntil([]() { return selfRemoveMS >= 0; });
            std::this_thread::sleep_for(std::chrono::milliseconds(500));
            return std::to_string(selfCalls.load()) + " " + std::to_string(selfRemoveMS.load());
        }) {
        for (auto*& p : churnPlugins) {
            if (!p) {
                p = new ChurnSyncPlugin();
            }
        }
        recvPlugin = new RecvLogPlugin();
        MultiSync::INSTANCE.addMultiSyncPlugin(recvPlugin);
        CommandManager::INSTANCE.addCommand(&data);
        CommandManager::INSTANCE.addCommand(&churn);
        CommandManager::INSTANCE.addCommand(&done);
        CommandManager::INSTANCE.addCommand(&timecode);
        CommandManager::INSTANCE.addCommand(&timecodes);
        CommandManager::INSTANCE.addCommand(&removeSlow);
        CommandManager::INSTANCE.addCommand(&removeSelf);
    }
    virtual ~MultiSyncTestPlugin() {
        MultiSync::INSTANCE.removeMultiSyncPlugin(recvPlugin);
        if (timecodePlugin) {
            MultiSync::INSTANCE.removeMultiSyncPlugin(timecodePlugin);
        }
        if (churner.joinable()) {
            churner.join();
        }
        CommandManager::INSTANCE.removeCommand(&data);
        CommandManager::INSTANCE.removeCommand(&churn);
        CommandManager::INSTANCE.removeCommand(&done);
        CommandManager::INSTANCE.removeCommand(&timecode);
        CommandManager::INSTANCE.removeCommand(&timecodes);
        CommandManager::INSTANCE.removeCommand(&removeSlow);
        CommandManager::INSTANCE.removeCommand(&removeSelf);
    }
    FnCommand data;
    FnCommand churn;
    FnCommand done;
    FnCommand timecode;
    FnCommand timecodes;
    FnCommand removeSlow;
    FnCommand removeSelf;
    std::thread churner;
    std::atomic<bool> churned{ false };
};

extern "C" {
FPPPlugins::Plugin* createPlugin() {
    return new MultiSyncTestPlugin();
}
}
