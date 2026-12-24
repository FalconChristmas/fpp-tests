#!/bin/sh
# Runs inside the container. Builds the exported tree at $1 with make target
# $2 (asan, tsan, debug, optimized or coverage) unless it was already built in
# this image (FPP_TESTS_IMAGE, set by prepare-tree.sh).
set -e
TREE="$1"
FLAVOR="$2"
cd "$TREE/src"
# A shared lock on the tree marks it in use: prepare-tree.sh's eviction skips
# it. (run.sh's container holds one for the whole run as well.)
exec 8< "$TREE"
flock -s 8
# Runs from several fpp-tests checkouts share the work volume. Build one tree
# at a time: two runs of one commit would otherwise build the same tree at
# once, and each build sizes -j to the whole VM's memory.
exec 9> "$(dirname "$TREE")/.build.lock"
flock 9
# A build that fails exits 10, which run.sh and run-web.sh pass on: outside
# pytest's 0-5, so verify-fix.sh can tell a tree that never built from a test
# that failed.
# FPP_TESTS_NOPCH (run.sh --nopch): "require" makes the build without the
# precompiled header the only one -- if a file doesn't include what it uses,
# the build fails. Anything else falls back to a PCH build when that one fails
# (see below), which old commits need.
NOPCH="${FPP_TESTS_NOPCH:-fallback}"
# A tree built in an older image is built again: its makefiles leave out what
# that image lacked (gst-rtsp-server, say), and fpp's own feature stamp then
# rebuilds what the new one adds.  Otherwise make finds nothing to do. So is a
# tree that fell back to the PCH when NOPCH is now required: its objects were
# never proven to build without it.
# (The stamp also says the tree was offered fppoled, which trees built before
# this script made it lack.)
STAMP="${FPP_TESTS_IMAGE:-} fppoled"
if [ -f .fpp-tests-built ] && [ "$(cat .fpp-tests-built)" = "$STAMP" ] &&
    { [ "$NOPCH" != require ] || [ "$(cat .fpp-tests-pch 2>/dev/null)" = nopch ]; }; then
    exit 0
fi
# Build-only fixes for old commits that don't compile under these flags. Each
# applies only where it applies cleanly; a tree that already has it is left
# alone. Name each after the fpp commit it backports.
for p in /tests/fixups/*.patch; do
    [ -f "$p" ] || continue
    if patch -d "$TREE" -p1 -N -s --dry-run < "$p" > /dev/null 2>&1; then
        echo "applying build fixup $(basename "$p")"
        patch -d "$TREE" -p1 -N -s < "$p"
    fi
done

# The compiler's temporaries go on the work volume: /tmp is a tmpfs (run.sh,
# for the fppinit sandbox's overlay), and -j$(nproc) ASan temporaries there
# count against the VM's memory and got the compilers OOM-killed.
export TMPDIR="$TREE/.build-tmp"
mkdir -p "$TMPDIR"
export CCACHE_DIR=/ccache
export CCACHE=ccache
# Every commit is exported to its own /work/<sha>-<flavor>, and with -g ccache
# hashes the compiler's working directory, so no tree ever hit another's
# objects: verify-fix's two sides were each a full build. Hash paths relative
# to the tree instead. (Debug info then names the first tree that compiled an
# object; gdb still has the functions and line numbers.)
export CCACHE_BASEDIR="$TREE"
export CCACHE_NOHASHDIR=1
# The coverage flavor is a -O0 --coverage build of the debug target; each
# fppd run adds to the .gcda counts next to the objects, and
# scripts/coverage-report.sh turns them into a report.
TARGET="$FLAVOR"
# The image's /etc/fpp/container makes FPP's makefiles leave out the cape
# tools, which fppinit's cape detection (and its scenarios) need; build them
# as on a device. Nothing in them needs a cape to build.
TARGET="$TARGET BUILD_FPPCAPEDETECT=1 BUILD_FPPRTC=1"
if [ "$FLAVOR" = coverage ]; then
    TARGET="debug BUILD_FPPCAPEDETECT=1 BUILD_FPPRTC=1 OPTIMIZE_FLAGS=-g\ -O0\ -Wno-psabi\ --coverage"
    export LDFLAGS=--coverage
    gcc -shared -fPIC -O2 -o "$TREE/gcov-exit.so" /tests/scripts/gcov-exit.c
fi
# One job per core, but no more than the memory holds: a sanitizer
# compile of the bigger files takes over a gigabyte, and 16 jobs in Docker
# Desktop's 8 GB VM got cc1plus OOM-killed.
JOBS=$(nproc)
MEM_JOBS=$(awk '/^MemTotal:/ { j = int($2 / 1200000); print (j < 1 ? 1 : j) }' /proc/meminfo)
[ "$MEM_JOBS" -lt "$JOBS" ] && JOBS=$MEM_JOBS
# DISTRIBUTED_COMPILE=1 turns off the precompiled header, which is built with
# the release flags whatever the target; it also proves every file includes
# what it uses. Older commits are not always clean that way (a header the PCH
# happened to supply), so unless NOPCH is required, a failure falls back to a
# PCH build of the rest -- PCH and NOPCH objects link together fine. That
# fallback is what lets a red check build an old parent; it also hides a NOPCH
# regression, which is why CI on fpp master requires NOPCH.
PCHMODE=nopch
if ! eval make -j"$JOBS" DISTRIBUTED_COMPILE=1 $TARGET > "$TREE/build.log" 2>&1; then
    if [ "$NOPCH" = require ]; then
        # Whatever this make relinked is no longer the tree the stamp vouches for.
        rm -f .fpp-tests-built .fpp-tests-pch
        grep -E "error|Error" "$TREE/build.log" | tail -40
        echo "NOPCH build failed (FPP_TESTS_NOPCH=require, so no fallback to the" \
            "precompiled header); full log in $TREE/build.log" >&2
        exit 10
    fi
    echo "NOPCH build failed, retrying with the precompiled header (pass --nopch to" \
        "fail here instead):" >&2
    grep -E "error:" "$TREE/build.log" | head -5 >&2
    PCHMODE=pch-fallback
    if ! eval make -j"$JOBS" $TARGET >> "$TREE/build.log" 2>&1; then
        grep -E "error|Error" "$TREE/build.log" | tail -40
        echo "build failed; full log in $TREE/build.log" >&2
        exit 10
    fi
fi
# fppoled, which the container marker leaves out too, on its own: an old commit
# whose fppoled doesn't build here still gets its fppd (the OLED scenarios then
# skip). With NOPCH required -- CI, on fpp master -- it has to build.
if ! eval make -j"$JOBS" DISTRIBUTED_COMPILE=1 $TARGET BUILD_FPPOLED=1 >> "$TREE/build.log" 2>&1; then
    grep -E "error:|Error" "$TREE/build.log" | tail -10 >&2
    if [ "$NOPCH" = require ]; then
        rm -f .fpp-tests-built .fpp-tests-pch
        echo "fppoled does not build; full log in $TREE/build.log" >&2
        exit 10
    fi
    rm -f fppoled
    echo "fppoled does not build at this commit: its scenarios will skip" >&2
fi
printf '%s' "$PCHMODE" > .fpp-tests-pch
printf '%s' "$STAMP" > .fpp-tests-built
# A tree is built once and never incrementally: one built in an older image is
# rebuilt from ccache, which holds every object. Dropping them takes a tree
# from ~540 MB to ~190 MB, so the work volume keeps more of them. (coverage's
# report reads the notes files next to the objects; leave that flavor alone.)
if [ "$FLAVOR" != coverage ]; then
    find "$TREE" -name '*.o' -delete
fi
