// A native (C++) plugin for test_playlist_parent_chain.py, built by
// plugin_build.py against the tree under test: a plugin slow to answer
// "query_next", the callback fppd makes, holding the playlist's lock, when an
// entry has finished and before it starts what plays next.
//
//   QN_HOLD      a file; while it exists, query_next for playlist
//                $QN_PLAYLIST creates "$QN_HOLD.in" and waits for it to go
//                (at most 10 s)

#include <cstdlib>
#include <fcntl.h>
#include <string>
#include <unistd.h>

#include <json/json.h>

#include "Plugin.h"

class QueryNextPlugin : public FPPPlugins::Plugin, public FPPPlugins::PlaylistEventPlugin {
public:
    QueryNextPlugin() :
        FPPPlugins::Plugin(PLUGIN_NAME) {
        const char* h = getenv("QN_HOLD");
        const char* p = getenv("QN_PLAYLIST");
        hold = h ? h : "";
        playlistName = p ? p : "";
    }
    void playlistCallback(const Json::Value& playlist, const std::string& action, const std::string& section, int item) override {
        if (action != "query_next" || playlist["name"].asString() != playlistName || access(hold.c_str(), F_OK) != 0) {
            return;
        }
        int fd = open((hold + ".in").c_str(), O_CREAT | O_WRONLY, 0644);
        if (fd >= 0) {
            close(fd);
        }
        for (int i = 0; i < 1000 && access(hold.c_str(), F_OK) == 0; i++) {
            usleep(10000);
        }
    }

private:
    std::string hold, playlistName;
};

extern "C" {
FPPPlugins::Plugin* createPlugin() {
    return new QueryNextPlugin();
}
}
