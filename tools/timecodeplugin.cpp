// A C++ plugin, "fpp-timecode", for test_timecode_sync.py: puts fppd where a
// timecode says, through the same calls the SMPTE and ArtNet timecode plugins
// make as frames arrive. Built against the tree under test by
// scenarios/throw_plugin.py.
//
// HTTP routes:
//   /timecode?ms=<ms>&pos=<pos>&pl=<playlist>   MultiSync::SyncPlaylistToMS();
//                pos is an item, -1 for the playlist's own running time, or -2
//                for the time codes set on its items
//   /timecode?stop=1                            MultiSync::SyncStopAll()

#include <string>

#include "MultiSync.h"
#include "Plugin.h"
#include "fpphttp.h"

namespace {

class TimecodePlugin : public FPPPlugin {
public:
    TimecodePlugin() :
        FPPPlugin("fpp-timecode") {}

    void registerApis() override {
        FPPPlugins::registerPluginApi("/timecode", [](const HttpRequestPtr& req, HttpCallback&& cb) {
            if (!req->getParameter("stop").empty()) {
                MultiSync::INSTANCE.SyncStopAll();
            } else {
                MultiSync::INSTANCE.SyncPlaylistToMS(std::stoull(req->getParameter("ms")),
                                                     std::stoi(req->getParameter("pos")),
                                                     req->getParameter("pl"), false);
            }
            cb(makeStringResponse("ok", 200, "text/plain"));
        });
    }
    void unregisterApis() override {
        FPPPlugins::unregisterPluginApi("/timecode");
    }
};

} // namespace

extern "C" FPPPlugins::Plugin* createPlugin() {
    return new TimecodePlugin();
}
