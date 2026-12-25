#!/bin/sh
# Why a coverage build left no .gcno files: run by device-make.sh, in fpp/src
# and with the build's environment (CCACHE_PREFIX, NOCC_*), when it finds none.
# Compiles one small file with --coverage by g++ alone, through nocc, and
# through ccache afresh and then from its cache, and says which of them brought
# the .gcno back and where the object would write its .gcda (another machine's
# directory there means the counts miss the tree too).
#
# Its files are in gcno-probe.*/ in the tree, and go when it is done: left
# there, the .gcno of the g++ alone is counted as fpp's own, and the merged
# report fails on a source file it can't find.
dir=$(mktemp -d "$PWD/gcno-probe.XXXXXX") || exit 1
trap 'rm -rf "$dir"' EXIT

gcda() {
    found=$(strings -a "$1" 2>/dev/null | grep -m1 '\.gcda$')
    echo "${found:-nowhere (not a coverage object)}"
}

# try NAME DIR COMPILER...: compiles in a directory of its own, which has to
# be the same one for ccache to find the first compile's result again
try() {
    name=$1
    out=$dir/$2
    shift 2
    if ! (cd "$out" && "$@" --coverage -O0 -c p.cpp -o p.o) > "$out/log" 2>&1; then
        echo "  $name: the compile failed: $(tail -1 "$out/log")"
        return
    fi
    [ -f "$out/p.gcno" ] && got="a .gcno" || got="NO .gcno"
    echo "  $name: $got, counts to $(gcda "$out/p.o")"
}

for d in plain prefix ccache; do
    mkdir "$dir/$d"
    # its own text each time, so that ccache has not seen it
    echo "int probe_$$(int a) { return a > $(date +%s) ? 1 : 2; }" > "$dir/$d/p.cpp"
done

echo "coverage build without a single .gcno:"
o=$(find . -path ./external -prune -o -path './gcno-probe.*' -prune -o -name '*.o' -print -quit)
if [ -n "$o" ]; then
    echo "  the build's $o: counts to $(gcda "$o")"
else
    echo "  the build left no object"
fi
try "g++ alone" plain g++
if [ -n "$CCACHE_PREFIX" ]; then
    try "$CCACHE_PREFIX" prefix "$CCACHE_PREFIX" g++
fi
if command -v ccache > /dev/null 2>&1; then
    try "ccache, a new file" ccache ccache g++
    # out of the way, so that only the cache can bring them back
    mkdir "$dir/first"
    for f in "$dir"/ccache/p.o "$dir"/ccache/p.gcno; do
        [ -f "$f" ] && mv "$f" "$dir/first/"
    done
    try "ccache, the same file again" ccache ccache g++
    echo "  $(ccache --version | head -1)"
fi
if [ -n "$NOCC_GO_EXECUTABLE" ]; then
    echo "  nocc: $("$NOCC_GO_EXECUTABLE" -version 2>&1 | head -1)"
fi
