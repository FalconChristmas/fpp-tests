// A native (C++) plugin that publishes over MQTT and sees what fppd publishes
// (test_mqtt_payloads_and_outages.py), built by plugin_build.py against the
// tree under test.
//
//   "MQTT Publish Raw" <topic> <message> <qos>
//                             mqtt->PublishRaw() (not retained); answers what
//                             it returned
//   "Status Publish Pauses"   answers the milliseconds between the end of one
//                             fppd_status and the start of the next, separated
//                             by commas: this plugin is an event handler that
//                             takes 1.2 s for each of them

#include <chrono>
#include <cstdlib>
#include <functional>
#include <list>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "Events.h"
#include "Plugin.h"
#include "commands/Commands.h"
#include "mqtt.h"

using Clock = std::chrono::steady_clock;

class FnCommand : public Command {
public:
    FnCommand(const std::string& n, std::function<std::string(const std::vector<std::string>&)> f) :
        Command(n), fn(f) {}
    std::unique_ptr<Command::Result> run(const std::vector<std::string>& args) override {
        return std::make_unique<Command::Result>(fn(args));
    }
    std::function<std::string(const std::vector<std::string>&)> fn;
};

class SlowHandler : public EventHandler {
public:
    bool Publish(const std::string& topic, const std::string& data) override {
        if (topic == "fppd_status") {
            auto start = Clock::now();
            std::this_thread::sleep_for(std::chrono::milliseconds(1200));
            std::lock_guard<std::mutex> l(lock);
            if (lastEnd != Clock::time_point()) {
                auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(start - lastEnd).count();
                pauses += (pauses.empty() ? "" : ",") + std::to_string(ms);
            }
            lastEnd = Clock::now();
        }
        return true;
    }
    bool Publish(const std::string& topic, const int value) override { return true; }
    void RegisterCallback(const std::string& topic) override {}
    void RemoveCallback(const std::string& topic) override {}
    void PrepareForShutdown() override {}

    std::mutex lock;
    Clock::time_point lastEnd;
    std::string pauses;
};

class MQTTPublishPlugin : public FPPPlugins::Plugin {
public:
    MQTTPublishPlugin() :
        FPPPlugins::Plugin("fpp-mqttpublish") {
        Events::AddEventHandler(&handler);
        add("MQTT Publish Raw", [](const std::vector<std::string>& a) {
            return std::to_string(mqtt->PublishRaw(a[0], a[1], false, std::atoi(a[2].c_str())));
        });
        add("Status Publish Pauses", [this](const std::vector<std::string>&) {
            std::lock_guard<std::mutex> l(handler.lock);
            return handler.pauses;
        });
    }
    virtual ~MQTTPublishPlugin() {
        Events::RemoveEventHandler(&handler);
        for (auto* c : commands) {
            CommandManager::INSTANCE.removeCommand(c);
            delete c;
        }
    }

private:
    void add(const std::string& n, std::function<std::string(const std::vector<std::string>&)> f) {
        commands.push_back(new FnCommand(n, f));
        CommandManager::INSTANCE.addCommand(commands.back());
    }
    SlowHandler handler;
    std::vector<Command*> commands;
};

extern "C" {
FPPPlugins::Plugin* createPlugin() {
    return new MQTTPublishPlugin();
}
}
