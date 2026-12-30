/* libbbsim.so: LD_PRELOAD into fppd what a BeagleBone (AM62x) has and a container doesn't, for the
 * tree's own BBShiftPanel, BBShiftString, BBB48String and BBBMatrix built by
 * bbsim.py.
 *
 *  - util/BBBPruUtils.cpp of the tree, which without a remoteproc maps
 *    ordinary memory for the PRUs ("FAKE_PRU").
 *  - The PocketBeagle 2's pins.
 *  - The PRUs' side of the hand-over. This is NOT the PRU firmware: it takes
 *    commands and drains the shared memory ring as pru/SMEMRing.hp and the
 *    .asm files document, and keeps what it is given for the test. Pin
 *    timing is out of its reach.
 *  - The ispc bit-plane functions, from MapPixelsByDepth.ispc.
 *
 * Files in $BBSIM_DIR:
 *   sim.log     one line per event: "v5 - <json>" (a Falcon packet), "run <pru> <program>", "init <pru>
 *               <hex>", "cmd <pru> <command> <first 1168 bytes of data RAM
 *               as hex>", "halt <pru>", "compile - <script> <arguments>",
 *               "pin - <name> <GPIO bank> <bit>"
 *   want<pru>   written by the test: the bytes in a panel frame, the outputs
 *               of BBB48String's program (ignored for BBShiftString). Answered with frame<pru>.bin, one whole frame,
 *               and dram<pru>.bin, the data RAM; then removed.
 *   nocompiler  while it exists, building a PRU program fails.
 *   stall       while it exists the PRUs take nothing.
 */
#include "fpp-pch.h"

#include "fpp-json.h"

#include <dlfcn.h>
#include <sys/mman.h>
#include <unistd.h>

#include <chrono>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "common.h"
#include "log.h"

static std::mutex simLock;
static std::string simProgram[2];

static int simMunmap(void* p, size_t n) {
    std::lock_guard<std::mutex> l(simLock);
    simProgram[0].clear();
    simProgram[1].clear();
    return munmap(p, n);
}
static void simEvent(const std::string& s) {
    const char* dir = getenv("BBSIM_DIR");
    if (FILE* f = dir ? fopen((std::string(dir) + "/sim.log").c_str(), "a") : nullptr) {
        fprintf(f, "%s\n", s.c_str());
        fclose(f);
    }
}
// installPRUFirmware() copies the program to /lib/firmware/am62x-pruN-fw.fpp
static bool simInstall(const std::string& from, const std::string& to) {
    int pru = to.find("-pru1-") != std::string::npos ? 1 : 0;
    std::lock_guard<std::mutex> l(simLock);
    simProgram[pru] = from.substr(from.rfind('/') + 1);
    simEvent("run " + std::to_string(pru) + " " + simProgram[pru]);
    return true;
}

#define munmap simMunmap
#define CopyFileContents simInstall
#define CompilePRUProgram realCompilePRUProgram
#include "BBBPruUtils.cpp" // bbsim.py's copy, its one block of arm64 asm a memcpy
#undef CompilePRUProgram
#undef CopyFileContents
#undef munmap

// The GPIO banks are found from the kernel's chips; here they are as listed.
#include "util/BBBUtils.cpp"

// BBB48String and BBBMatrix build their PRU programs as they start, with TI's
// compiler. The programs here are only names, and "nocompiler" in $BBSIM_DIR
// makes the build fail, which leaves none.
void CompilePRUProgram(const std::string& script, const std::vector<std::string>& args) {
    std::string line = "compile - " + script.substr(script.rfind('/') + 1);
    for (auto& a : args) line += " " + a;
    simEvent(line);
    std::vector<std::string> made = { "/tmp/FalconWS281x.out" };
    if (script.ends_with("compileMatrix.sh")) {
        made = { "/tmp/FalconMatrix.out", "/tmp/FalconMatrixPRUCpy.out" };
    } else if (script.ends_with("_gpio0.sh")) {
        made = { "/tmp/FalconWS281x_gpio0.out" };
    }
    bool fails = access((std::string(getenv("BBSIM_DIR")) + "/nocompiler").c_str(), F_OK) == 0;
    for (auto& m : made) {
        unlink(m.c_str());
        if (!fails) PutFileContents(m, "a PRU program\n");
    }
}

static std::string hex(const uint8_t* p, size_t n) {
    std::string s;
    char b[3];
    for (size_t i = 0; i < n; i++) {
        snprintf(b, sizeof(b), "%02x", p[i]);
        s += b;
    }
    return s;
}

class Sim {
public:
    Sim() {
        const char* d = getenv("BBSIM_DIR");
        if (d) {
            dir = d;
            std::thread(&Sim::loop, this).detach();
        }
    }

private:
    std::string dir;
    std::vector<uint8_t> frame[2];

    void save(const std::string& name, const uint8_t* p, size_t n) {
        std::string path = dir + "/" + name;
        if (FILE* f = fopen((path + ".tmp").c_str(), "wb")) {
            fwrite(p, 1, n, f);
            fclose(f);
            rename((path + ".tmp").c_str(), path.c_str());
        }
    }
    void answer(int pru, const uint8_t* dram) {
        std::string n = std::to_string(pru);
        save("dram" + n + ".bin", dram, 8192);
        save("frame" + n + ".bin", frame[pru].data(), frame[pru].size());
        frame[pru].clear();
        unlink((dir + "/want" + n).c_str());
    }
    size_t want(int pru) {
        size_t v = 0;
        if (FILE* f = fopen((dir + "/want" + std::to_string(pru)).c_str(), "r")) {
            if (fscanf(f, "%zu", &v) != 1) v = 0;
            fclose(f);
        }
        return v;
    }
    struct Ring {
        uint8_t* data;
        volatile uint32_t* ctrl;
        uint32_t base, size;
    };
    bool ring(int pru, Ring& r) {
        volatile uint32_t* rc = (volatile uint32_t*)(prus[pru].dataRam + 0x1FF0);
        r.base = rc[0];
        r.size = rc[1];
        if (!r.size || r.base < 0x10000 || r.base - 0x10000 + r.size + 8 > 32768) return false;
        r.data = prus[pru].sharedRam + (r.base - 0x10000);
        r.ctrl = (volatile uint32_t*)(r.data + r.size);
        return true;
    }

    // the counters count bytes since attach(), so a frame starts at a
    // multiple of its length
    void panelRing(int pru) {
        Ring r;
        if (!ring(pru, r)) return;
        uint32_t made = r.ctrl[0], used = r.ctrl[1];
        __sync_synchronize();
        size_t w = want(pru);
        for (; used != made; used++) {
            if (w && (used % w == 0 || !frame[pru].empty())) {
                frame[pru].push_back(r.data[used % r.size]);
                if (frame[pru].size() == w) {
                    answer(pru, prus[pru].dataRam);
                    w = 0;
                }
            }
        }
        r.ctrl[1] = used;
    }

    void panel(int pru, bool pwm) {
        uint8_t* dram = prus[pru].dataRam;
        volatile uint16_t* cmd = (volatile uint16_t*)(dram + 4);
        uint16_t c = *cmd;
        if (c == 0xFFFF) {
            simEvent("halt " + std::to_string(pru));
            *(volatile uint16_t*)(dram + 6) = 0;
            *cmd = 0;
        } else if (!pwm && c == 0xFFF0) {
            simEvent("init " + std::to_string(pru) + " " + hex(dram + 0x1E00, 64));
            *cmd = 0;
        } else if (pwm && c) {
            simEvent("cmd " + std::to_string(pru) + " " + std::to_string(c) + " " + hex(dram, 1168));
            *cmd = 0;
        }
        panelRing(pru);
    }

    void strings(int pru, int perByte) {
        uint8_t* dram = prus[pru].dataRam;
        volatile uint32_t* cmd = (volatile uint32_t*)(dram + 8);
        uint32_t c = *cmd;
        if (c == 0xFFFF) {
            simEvent("halt " + std::to_string(pru));
            *(volatile uint32_t*)(dram + 12) = 0xFFFF;
            *cmd = 0;
            return;
        }
        Ring r;
        if (!c || !ring(pru, r)) return;
        volatile uint32_t* start = (volatile uint32_t*)dram;
        if (*start) {
            r.ctrl[1] = *start;
            *start = 0;
            frame[pru].clear();
        }
        size_t total = (size_t)(c & 0xFFFF) * perByte;
        if (c & 0x20000) total += (c & 0x40000 ? 2 : 1) * 57 * (size_t)perByte;
        uint32_t made = r.ctrl[0] - r.base, used = r.ctrl[1] - r.base;
        __sync_synchronize();
        while (used % r.size != made % r.size && frame[pru].size() < total) {
            used %= r.size;
            frame[pru].push_back(r.data[used++]);
        }
        r.ctrl[1] = r.base + used % r.size;
        if (frame[pru].size() < total) return;
        if (want(pru)) {
            answer(pru, dram);
        }
        frame[pru].clear();
        ++*(volatile uint32_t*)(dram + 0x1FE4);
        *cmd = 0;
    }

    // One frame lies in the DDR region, at the address the command goes with.
    void ddrFrame(int pru, size_t bytes) {
        uint8_t* dram = prus[pru].dataRam;
        size_t off = *(volatile uint32_t*)dram - ddr_phy_mem_loc;
        if (off + bytes <= ddr_filelen) {
            frame[pru].assign(ddr_mem_loc + off, ddr_mem_loc + off + bytes);
            answer(pru, dram);
        }
    }

    // BBB48String and BBBMatrix: "want" is the bytes per string byte (the
    // outputs its program is built for), or in a matrix's frame.
    void ddrOutput(int pru, bool matrix) {
        volatile uint32_t* cmd = (volatile uint32_t*)(prus[pru].dataRam + 4);
        uint32_t c = *cmd;
        if (!c) return;
        size_t w = want(pru);
        if (c == (matrix ? 0xFF : 0xFFFF)) {
            simEvent("halt " + std::to_string(pru));
            ((volatile uint32_t*)cmd)[1] = c;
        } else if (w) {
            ddrFrame(pru, matrix ? w : w * ((c & 0x7FFF) + (c & 0x10000 ? 57 : 0)));
        }
        *cmd = 0;
    }

    void loop() {
        while (true) {
            usleep(500);
            std::lock_guard<std::mutex> l(simLock);
            if (!base_memory_location || access((dir + "/stall").c_str(), F_OK) == 0) continue;
            for (int pru = 0; pru < 2; pru++) {
                const std::string& p = simProgram[pru];
                if (p.starts_with("BBShiftString_pru")) {
                    strings(pru, p.ends_with("_16.out") ? 128 : 64);
                } else if (pru == 1 && p.starts_with("BBShiftPanel_pwm")) {
                    panel(pru, true);
                } else if (pru == 1 && p.starts_with("BBShiftPanel")) {
                    panel(pru, false);
                } else if (p == "FalconMatrix.out") {
                    ddrOutput(pru, true);
                } else if (p.starts_with("FalconWS281x")) {
                    ddrOutput(pru, false);
                }
            }
        }
    }
};

// libFalconV5.so is a closed ARM binary. Stand-ins: a packet of 57 times 0x55
// for each one asked for, logged as "v5 - <json>"; no reply ever decodes.
extern "C" bool encodeFalconV5Packet(const Json::Value& d, uint8_t* packet) {
    Json::StreamWriterBuilder b;
    b["indentation"] = "";
    simEvent("v5 - " + Json::writeString(b, d));
    memset(packet, 0x55, 57);
    return true;
}
extern "C" bool decodeFalconV5Packet(uint8_t*, Json::Value&) {
    return false;
}

// Only fppd wants this library: a child would load libfpp with it.
__attribute__((constructor)) static void bbsimNotInChildren() {
    std::string kept;
    for (auto& one : split(getenv("LD_PRELOAD") ? getenv("LD_PRELOAD") : "", ' ')) {
        if (!one.ends_with("/libbbsim.so")) kept += (kept.empty() ? "" : " ") + one;
    }
    setenv("LD_PRELOAD", kept.c_str(), 1);
}

// CapeUtils waits 15 seconds for an i2c bus the container will never have.
extern "C" int access(const char* path, int mode) noexcept {
    using Access = int (*)(const char*, int);
    static Access next = (Access)dlsym(RTLD_NEXT, "access");
    if (strncmp(path, "/sys/bus/i2c/devices/i2c-", 25) == 0) return 0;
    return next(path, mode);
}

// Preloaded, so this is the one fppd calls: a Beagle's pins in place of the
// container's. fppd's own provider is left alone: it deletes that at exit.
void PinCapabilities::InitGPIO(const std::string& process, PinCapabilitiesProvider*) {
    using Init = void (*)(const std::string&, PinCapabilitiesProvider*);
    Init next = (Init)dlsym(RTLD_NEXT, "_ZN15PinCapabilities8InitGPIOERKNSt7__cxx1112basic_stringIcSt11char_traitsIcESaIcEEE"
                                       "P23PinCapabilitiesProvider");
    registersMemMapped = true;
    for (int i = 0; i < 4; i++) bbGPIOMap[i] = i;
    next(process, new BBBPinProvider());
    for (auto& name : getPinNames()) {
        const PinCapabilities& p = getPinByName(name);
        simEvent("pin - " + name + " " + std::to_string(p.mappedGPIOIdx()) + " " + std::to_string(p.mappedGPIO()));
    }
    new Sim();
}

namespace ispc {
extern "C" {
void MapPixelsByDepth16(const uint16_t* data, uint32_t start, uint32_t end, uint32_t bits,
                        uint16_t* r0, uint16_t* r1, uint16_t* r2, uint16_t* r3, uint16_t* r4, uint16_t* r5,
                        uint16_t* r6, uint16_t* r7, uint16_t* r8, uint16_t* r9, uint16_t* r10, uint16_t* r11,
                        uint16_t* r12, uint16_t* r13, uint16_t* r14, uint16_t* r15) {
    uint16_t* res[] = { r0, r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, r11, r12, r13, r14, r15 };
    for (uint32_t x = start; x < end; x += 16) {
        for (uint32_t b = 0; b < std::max(bits, 6u); b++) {
            uint16_t v = 0;
            for (int i = 0; i < 16; i++) v |= ((data[x + i] >> b) & 1) << i;
            res[b][(x - start) / 16] = v;
        }
    }
}
static void mapPWM(const uint16_t* data, uint32_t start, uint32_t end, uint16_t* out, uint32_t stride) {
    for (uint32_t y = start; y < end; y++) {
        for (uint32_t x = 0; x < stride; x += 16) {
            for (int b = 0; b < 16; b++) {
                uint16_t v = 0;
                for (int i = 0; i < 16; i++) v |= ((data[y * stride + x + i] >> (15 - b)) & 1) << i;
                out[y * stride + x / 16 + b * (stride / 16)] = v;
            }
        }
    }
}
void MapPixelsForPWM(const uint16_t* data, uint32_t start, uint32_t end, uint16_t* out) {
    mapPWM(data, start, end, out, 48);
}
void MapPixelsForPWM16(const uint16_t* data, uint32_t start, uint32_t end, uint16_t* out) {
    mapPWM(data, start, end, out, 96);
}
}
}
