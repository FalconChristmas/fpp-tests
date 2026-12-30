// A native plugin for test_schedule_damaged_entries.py: "Throw Test Command
// <kind>" throws a std::runtime_error for "exception", and an int for anything
// else. Built like schedule_slowcmd.cpp.

#include <stdexcept>
#include <string>
#include <vector>

#include "Plugin.h"
#include "commands/Commands.h"

class ThrowCommand : public Command {
public:
    ThrowCommand() :
        Command("Throw Test Command") {}
    std::unique_ptr<Command::Result> run(const std::vector<std::string>& args) override {
        if (!args.empty() && args[0] == "exception") {
            throw std::runtime_error("thrown on purpose");
        }
        throw 42;
    }
};

class ThrowCommandPlugin : public FPPPlugins::Plugin {
public:
    ThrowCommandPlugin() :
        FPPPlugins::Plugin(PLUGIN_NAME) {
        CommandManager::INSTANCE.addCommand(command);
    }
    virtual ~ThrowCommandPlugin() {
        CommandManager::INSTANCE.removeCommand(command);
        delete command;
    }

private:
    ThrowCommand* command = new ThrowCommand();
};

extern "C" {
FPPPlugins::Plugin* createPlugin() {
    return new ThrowCommandPlugin();
}
}
