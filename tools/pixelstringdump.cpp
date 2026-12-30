// A C++ plugin, "PixelStringDump", for test_pixel_string_output.py: a pixel
// string channel output with no hardware behind it, which writes the bytes
// each port would put on the wire to a file, every frame. Built against the
// tree under test by scenarios/throw_plugin.py.
//
// Each entry in the output's "outputs" is a PixelString config, as the
// DPIPixels and BeagleBone string outputs take, plus:
//   "dumpFile"  where the port's bytes go: replaced whole each frame
//   "cape"      optional: what a cape's pinout would say of the port, such as
//               {"inverted": true}
//   "infoFile"  optional: written once the port is set up. A line "gpio
//               <offset> <0|1>" for each time the port's line is let go or
//               taken back, and a line "tables <8 bit> <16 bit>" for each
//               virtual string: the addresses of its brightness tables.
//
// Out of test mode a port's bytes are PixelString::prepareOutput()'s, the
// buffer the string drivers bit-flip onto their pins; in test mode they are
// what the string tester makes of the port, handed over exactly as
// DPIPixelsOutput::PrepData() does.

#include <cstdio>
#include <string>
#include <type_traits>
#include <unistd.h>
#include <list>
#include <vector>

#include <json/json.h>

#include "Plugin.h"
#include "channeloutput/ChannelOutput.h"
#include "channeloutput/PixelString.h"
#include "channeloutput/stringtesters/PixelStringTester.h"
#include "Sequence.h"
#include "log.h"
#include "overlays/PixelOverlay.h"

namespace {

// m_outputChannels became m_outputBytes when protocol preambles came in;
// take whichever the tree has
template <class T>
auto wireBytes(const T* p, int) -> decltype(p->m_outputBytes) { return p->m_outputBytes; }
template <class T>
auto wireBytes(const T* p, long) -> decltype(p->m_outputChannels) { return p->m_outputChannels; }

template <class T>
auto wideTable(const T& vs, int) -> decltype((const void*)vs.brightnessMap16) { return vs.brightnessMap16; }
template <class T>
const void* wideTable(const T& vs, long) { return nullptr; }

template <class T>
auto initPort(T* ps, const Json::Value& s, Json::Value* cape, int) -> decltype(ps->Init(s, cape)) { return ps->Init(s, cape); }
template <class T>
int initPort(T* ps, const Json::Value& s, Json::Value* cape, long) { return ps->Init(s); }

struct DumpPort {
    PixelString* ps = nullptr;
    std::string file;
};

class PixelStringDumpOutput : public ChannelOutput {
public:
    PixelStringDumpOutput(unsigned int startChannel, unsigned int channelCount) :
        ChannelOutput(startChannel, channelCount) {}
    virtual ~PixelStringDumpOutput() { closePorts(); }

    virtual std::string GetOutputType() const override { return "PixelStringDump"; }

    virtual int Init(Json::Value config) override {
        for (unsigned int i = 0; i < config["outputs"].size(); i++) {
            Json::Value s = config["outputs"][i];
            DumpPort p;
            p.file = s["dumpFile"].asString();
            p.ps = new PixelString(true);
            ports.push_back(p);
            Json::Value cape = s["cape"];
            if (!initPort(p.ps, s, cape.isNull() ? nullptr : &cape, 0)) {
                return 0;
            }
            if (s.isMember("infoFile")) {
                describe(s["infoFile"].asString(), p.ps);
            }
        }
        // as the string drivers do, so the overlay models they auto-create
        // can be checked
        std::vector<PixelString*> all;
        for (auto& p : ports) {
            all.push_back(p.ps);
        }
        PixelString::AutoCreateOverlayModels(all, autoModels);
        return ChannelOutput::Init(config);
    }
    virtual int Close() override {
        for (auto& n : autoModels) {
            PixelOverlayManager::INSTANCE.removeAutoOverlayModel(n);
        }
        autoModels.clear();
        closePorts();
        return ChannelOutput::Close();
    }
    virtual bool SupportsTesting() const override { return true; }
    virtual void OverlayTestData(unsigned char* channelData, int cycleNum, float percentOfCycle, int testType, const Json::Value& config) override {
        testCycle = cycleNum;
        testType_ = testType;
        testPercent = percentOfCycle;
    }
    virtual void PrepData(unsigned char* channelData) override {
        PixelStringTester* tester = nullptr;
        if (testType_ && testCycle >= 0) {
            tester = PixelStringTester::getPixelStringTester(testType_);
            if (tester) {
                tester->prepareTestData(testCycle, testPercent);
            }
        }
        for (auto& p : ports) {
            uint32_t len = wireBytes(p.ps, 0);
            uint8_t* out = tester ? tester->createTestData(p.ps, testCycle, testPercent, channelData, len)
                                  : p.ps->prepareOutput(channelData);
            dump(p.file, out, len);
        }
        testCycle = -1;
    }
    virtual int SendData(unsigned char* channelData) override { return m_channelCount; }
    virtual void DumpConfig(void) override {
        for (auto& p : ports) {
            p.ps->DumpConfig();
        }
        ChannelOutput::DumpConfig();
    }
    virtual void GetRequiredChannelRanges(const std::function<void(int, int)>& addRange) override {
        for (auto& p : ports) {
            for (auto& vs : p.ps->m_virtualStrings) {
                // A placeholder for an empty receiver is parked on the off
                // channel and has none: real outputs leave it out of their ranges.
                if (vs.pixelCount && vs.startChannel < FPPD_MAX_CHANNELS) {
                    addRange(vs.startChannel, vs.startChannel + vs.pixelCount * vs.channelsPerNode() - 1);
                }
            }
        }
    }

private:
    static void describe(const std::string& file, PixelString* ps) {
        std::string tmp = file + ".tmp";
        FILE* f = fopen(tmp.c_str(), "w");
        if (!f) {
            LogErr(VB_CHANNELOUT, "PixelStringDump: could not write %s\n", tmp.c_str());
            return;
        }
        for (auto& c : ps->m_gpioCommands) {
            fprintf(f, "gpio %d %d\n", c.channelOffset, c.type);
        }
        for (auto& vs : ps->m_virtualStrings) {
            fprintf(f, "tables %p %p\n", (const void*)vs.brightnessMap, wideTable(vs, 0));
        }
        fclose(f);
        rename(tmp.c_str(), file.c_str());
    }
    static void dump(const std::string& file, const uint8_t* data, uint32_t len) {
        // written aside and renamed over, so a reader never sees half a frame
        std::string tmp = file + ".tmp";
        FILE* f = fopen(tmp.c_str(), "wb");
        if (!f) {
            LogErr(VB_CHANNELOUT, "PixelStringDump: could not write %s\n", tmp.c_str());
            return;
        }
        if (len) {
            fwrite(data, 1, len, f);
        }
        fclose(f);
        rename(tmp.c_str(), file.c_str());
    }
    void closePorts() {
        for (auto& p : ports) {
            delete p.ps;
        }
        ports.clear();
    }

    std::vector<DumpPort> ports;
    std::list<std::string> autoModels;
    int testCycle = -1;
    int testType_ = 0;
    float testPercent = 0;
};

class PixelStringDumpPlugin : public FPPPlugins::Plugin, public FPPPlugins::ChannelOutputPlugin {
public:
    PixelStringDumpPlugin() :
        FPPPlugins::Plugin("PixelStringDump") {}
    virtual ChannelOutput* createChannelOutput(unsigned int startChannel, unsigned int channelCount) override {
        return new PixelStringDumpOutput(startChannel, channelCount);
    }
};

} // namespace

extern "C" {
FPPPlugins::Plugin* createPlugin() {
    return new PixelStringDumpPlugin();
}
}
