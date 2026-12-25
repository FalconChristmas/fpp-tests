#!/bin/sh
# make for a device run (the Device workflow and the nightly's device jobs),
# run in fpp/src: make "$@" into build.log, printing its errors if it fails.
# A BeagleBone compiles nothing itself -- it would thrash the board -- but
# through nocc, on the servers the runner's .env names (NOCC_SERVERS,
# semicolon-separated: with any other separator nocc quietly compiles
# locally). DISTRIBUTED_COMPILE drops the precompiled header, which nocc
# can't send.
#
# "coverage" as the target is the coverage flavor, as build-fpp.sh makes it
# in Docker: the debug target at -O0 with --coverage, and gcov-exit.so beside
# the tree (scenarios/fppd.py preloads it: fppd leaves through _exit(), which
# otherwise writes no counts). On a BeagleBone it goes through nocc too,
# which has to bring back each compile's .gcno beside its object. Where nocc
# loses them (the panel test box's does), a board with cores enough compiles
# the coverage flavor itself.
set -e

# Does nocc bring the .gcno back? Four files at once: nocc picks the server by
# the file's name, and one bad server is enough to lose some.
nocc_keeps_gcno() {
    probe=$(mktemp -d)
    for i in 1 2 3 4; do
        echo "int probe$i(int a) { return a > $i ? 1 : 2; }" > "$probe/p$i.cpp"
        (cd "$probe" && nocc g++ --coverage -O0 -c "p$i.cpp" -o "p$i.o" > /dev/null 2>&1) &
    done
    wait
    kept=$(find "$probe" -name '*.gcno' | wc -l)
    rm -rf "$probe"
    [ "$kept" -eq 4 ]
}

# -j for a build on the board itself, by its memory in kB and its cores: as
# FPP's own ComputeMakeParallelism (scripts/functions) has it
local_jobs() {
    if [ "$1" -lt 512000 ]; then n=1
    elif [ "$1" -lt 700000 ]; then n=2
    elif [ "$1" -lt 1000000 ]; then n=3
    else n=$2
    fi
    [ "$n" -gt "$2" ] && n=$2
    echo "$n"
}

coverage=
if [ "$1" = coverage ]; then
    coverage=1
    shift
    set -- debug "OPTIMIZE_FLAGS=-g -O0 -Wno-psabi --coverage" "$@"
    export LDFLAGS=--coverage
fi
if grep -qi beagle /proc/device-tree/model 2>/dev/null; then
    if [ -z "$NOCC_SERVERS" ]; then
        echo "a BeagleBone builds through nocc: set NOCC_SERVERS in the runner's .env" >&2
        exit 1
    fi
    export NOCC_GO_EXECUTABLE="${NOCC_GO_EXECUTABLE:-/usr/bin/nocc-daemon}" CCACHE_PREFIX=nocc
    # -j3 for a 512MB board, -j5 for 1GB
    mem=$(awk '/^MemTotal/ { print $2 }' /proc/meminfo)
    cores=$(nproc)
    if [ -n "$coverage" ] && [ "$cores" -gt 1 ] && ! nocc_keeps_gcno; then
        # fpp's setup.mk compiles through nocc whenever NOCC_SERVERS or
        # NOCC_DISCOVER_MDNS is set, whatever CCACHE says. And a cache of its
        # own: ccache doesn't count the prefix as part of a compile, so the
        # usual one would hand back nocc's results, which have no .gcno (and
        # the panel test box's can't be written to by the runner). That leaves
        # the user's ccache.conf out, so the sloppiness a precompiled header
        # needs is set here; empty, CCACHE_PREFIX overrides a system one's.
        jobs=$(local_jobs "$mem" "$cores")
        echo "::warning::nocc loses the .gcno files here: compiling on the board itself, -j$jobs (slow until ccache has it)"
        unset NOCC_SERVERS NOCC_DISCOVER_MDNS NOCC_GO_EXECUTABLE
        export CCACHE_PREFIX= CCACHE_NAMESPACE=coverage-local
        export CCACHE_DIR="$HOME/.ccache-coverage-local" CCACHE_SLOPPINESS=pch_defines,time_macros
        set -- -j"$jobs" "$@"
    else
        set -- DISTRIBUTED_COMPILE=1 -j"$([ "$mem" -gt 700000 ] && echo 5 || echo 3)" "$@"
    fi
else
    set -- -j"$(nproc)" "$@"
fi
# A tree kept between runs (an AM335x board's) may have been built another
# way: make rebuilds nothing for new flags, so a debug tree's objects would
# stand in a coverage build without their .gcno. Other arguments than last
# time, or none recorded, start it clean.
if [ "$(cat .device-make 2>/dev/null)" != "$*" ]; then
    make clean > /dev/null 2>&1 || true
fi
echo "$*" > .device-make
if ! make "$@" > build.log 2>&1; then
    grep -E "error|Error" build.log | tail -40
    exit 1
fi
if [ -n "$coverage" ]; then
    # A compile whose .gcno never came back builds and runs all the same, and
    # only the report comes out empty (the panel test box's, every night since
    # it joined). Say here what lost them; coverage-report.sh then fails.
    if [ -z "$(find . -path ./external -prune -o -name '*.gcno' -print -quit)" ]; then
        "$(dirname "$0")/gcno-probe.sh" || true
    fi
    gcc -shared -fPIC -O2 -o ../gcov-exit.so "$(dirname "$0")/gcov-exit.c"
fi
