#!/usr/bin/env python3
"""Generate mutants of fppd's C++ sources, all in one build, or of the web UI's PHP.

    scripts/mutants.py TREE OUT.json FILE... [--drop BUILD.LOG]

TREE is an exported fpp tree, FILE paths in it (src/playlist/Playlist.cpp).
Each file is rewritten in place (its original kept beside it as FILE.orig) so
that every mutant is compiled in and off, and FPP_MUTANT=<id> in fppd's
environment turns one on. So fppd is built once, not once per mutant, and any
number of mutants can be tried side by side on the one tree. OUT.json lists them.

With FPP_MUTANT_REACH=<file>, fppd appends "<test>\\t<id>" the first time it
gets to a mutant: which tests can notice it at all. scripts/mutate-run.py
uses that to run only those.

PHP files (www/backup.php) are rewritten the same way, functions only, but read
the mutant's id from /tmp/fpp_mutant in the player at each request, and append
the ids reached to /tmp/fpp_mutant_reach when that file exists.

A mutant that does not compile is dropped by giving the failed build's log to
--drop and building again (repeat until it builds; the dropped ones are kept
in OUT.json.dropped).

Mutants: a condition always true or always false, < for <=, == for !=, && for
||, true for false, x + 1 for x - 1, and a call, assignment, continue, break
or plain return left out. Logging is left alone.

Needs tree-sitter, tree-sitter-cpp and tree-sitter-php (pip).
"""
import argparse
import json
import os
import re

import tree_sitter
import tree_sitter_cpp
import tree_sitter_php

HEADER = r'''#pragma once
#include <atomic>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <string>
#include <unistd.h>
inline void fppMutantReached(int n) {
    static std::atomic<bool> seen[20000];
    if (seen[n].load(std::memory_order_relaxed) || seen[n].exchange(true)) return;
    int e = errno;
    const char* t = getenv("PYTEST_CURRENT_TEST");
    std::string s(t ? t : "?");
    s = s.substr(0, s.rfind(" (")) + "\t" + std::to_string(n) + "\n";
    int fd = open(getenv("FPP_MUTANT_REACH"), O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0666);
    if (fd >= 0) { if (write(fd, s.data(), s.size()) < 0) {} close(fd); }
    errno = e;
}
inline bool MUT(int n) {
    static const int on = getenv("FPP_MUTANT") ? atoi(getenv("FPP_MUTANT")) : 0;
    static const bool reach = getenv("FPP_MUTANT_REACH") != nullptr;
    if (reach) fppMutantReached(n);
    return n == on;
}
'''
PHP_HEADER = r'''<?php
if (!function_exists('MUT')) {
    function MUT($n)
    {
        static $on = null, $seen = array();
        if ($on === null) {
            $on = intval(@file_get_contents('/tmp/fpp_mutant'));
        }
        if (!isset($seen[$n])) {
            $seen[$n] = 1;
            if (@file_exists('/tmp/fpp_mutant_reach')) {
                @file_put_contents('/tmp/fpp_mutant_reach', "$n\n", FILE_APPEND | LOCK_EX);
            }
        }
        return $n === $on;
    }
}
?>'''
SWAP = {"===": "!==", "!==": "===", "<": "<=", "<=": "<", ">": ">=", ">=": ">", "==": "!=", "!=": "==", "&&": "||", "||": "&&"}
SKIP_CALLS = re.compile(r"^\s*(error_log|Log(Err|Warn|Info|Debug|Excess|MaskIsSet|_?\w*)\b|printf|fprintf|std::(unique_lock|lock_guard)|pthread_setname|SetThreadName)")
SKIP_NODES = {"preproc_if", "preproc_ifdef", "preproc_def", "preproc_function_def", "template_argument_list",
              "static_assert_declaration", "case_statement_value", "field_declaration_list", "enumerator_list"}


class File:
    def __init__(self, path, src, first, dropped):
        self.path, self.src, self.n, self.dropped = path, src, first, dropped
        self.mutants = []
        self.php = path.endswith(".php")

    def raw(self, node):
        return self.src[node.start_byte:node.end_byte].decode()

    def add(self, node, kind, new=""):
        """A new mutant's id, or 0 when it is one the build dropped."""
        line, col = node.start_point[0] + 1, node.start_point[1]
        key = f"{self.path}:{line}:{col}:{kind}"
        if key in self.dropped:
            return 0
        self.n += 1
        fn = node
        while fn.parent and fn.type != "function_definition":
            fn = fn.parent
        d = fn.child_by_field_name("declarator") if fn.type == "function_definition" else None
        self.mutants.append({"id": self.n, "key": key, "file": self.path, "line": line,
                             "end": node.end_point[0] + 1, "kind": kind, "old": self.raw(node)[:200], "new": new[:200],
                             "function": self.raw(d).split("(")[0].strip() if d else ""})
        return self.n

    def plain(self, node):
        """Can its text be repeated on one line?"""
        t = self.raw(node)
        return not node.has_error and "//" not in t and "#" not in t and 'R"' not in t and "[&" not in t and "[=" not in t and "[this" not in t

    def one(self, node):
        return " ".join(self.raw(node).split("\n"))

    def kids(self, node):
        out, pos = [], node.start_byte
        for c in node.children:
            out.append(self.src[pos:c.start_byte].decode())
            out.append(self.render(c))
            pos = c.end_byte
        out.append(self.src[pos:node.end_byte].decode())
        return "".join(out)

    def render(self, node, live=None):
        t = node.type
        if t in SKIP_NODES or node.has_error and t in ("expression_statement", "binary_expression"):
            return self.raw(node)
        if t == "expression_statement":
            e = node.named_children[0] if node.named_children else None
            if e is None or SKIP_CALLS.match(self.raw(e)):
                return self.raw(node)
            if e.type in ("call_expression", "function_call_expression", "member_call_expression", "augmented_assignment_expression", "assignment_expression", "update_expression") and node.parent.type not in ("for_statement", "for_range_loop"):
                n = self.add(node, "drop")
                if n:
                    # braces: an else after it must not become this if's
                    return f"{{ if (!MUT({n})) {{ {self.kids(node)} }} }}"
            return self.kids(node)
        if t in ("continue_statement", "break_statement") or t == "return_statement" and not node.named_children:
            # a break that ends a case is left: without it the compiler only warns, but so does every reader
            if not (t == "break_statement" and node.parent.type == "case_statement"):
                n = self.add(node, "drop")
                if n:
                    return f"{{ if (!MUT({n})) {{ {self.raw(node)} }} }}"
            return self.raw(node)
        if t in ("if_statement", "else_if_clause") and not any(c.type == "constexpr" for c in node.children):
            cond = node.child_by_field_name("condition")
            v = cond.named_children[0] if cond and self.php and cond.named_children else cond.child_by_field_name("value") if cond else None
            if v is not None and cond.child_by_field_name("initializer") is None and v.type != "declaration" and self.src[cond.start_byte:cond.start_byte + 1] == b"(" and cond.named_child_count == 1:
                # an if around nothing but a log line is not worth one
                body = node.child_by_field_name("body" if self.php else "consequence")
                b = self.raw(body).strip("{} \n\t")
                if "LogMaskIsSet" in self.raw(cond) or SKIP_CALLS.match(b) and b.count(";") == 1:
                    return self.raw(node)
                a, f = self.add(v, "true", "true"), self.add(v, "false", "false")
                inner = f"(bool) ({self.render(v)})" if self.php else f"static_cast<bool>({self.render(v)})"
                if f:
                    inner = f"(!MUT({f}) && {inner})"
                if a:
                    inner = f"(MUT({a}) || {inner})"
                head = self.src[node.start_byte:v.start_byte].decode()
                rest, pos = [], v.end_byte
                rest.append(self.src[pos:cond.end_byte].decode())
                pos = cond.end_byte
                for c in node.children:
                    if c.start_byte < cond.end_byte:
                        continue
                    rest.append(self.src[pos:c.start_byte].decode())
                    rest.append(self.render(c))
                    pos = c.end_byte
                return head + inner + "".join(rest)
        if t == "binary_expression" and self.plain(node):
            op = self.raw(node.child_by_field_name("operator"))
            l, r = node.child_by_field_name("left"), node.child_by_field_name("right")
            new = SWAP.get(op)
            if op in "+-" and "number_literal" in (l.type, r.type) and '"' not in self.raw(node):
                new = "-" if op == "+" else "+"
            if new:
                n = self.add(node, op + " to " + new, f"{self.one(l)} {new} {self.one(r)}")
                if n:
                    return f"(MUT({n}) ? ({self.one(l)} {new} {self.one(r)}) : ({self.kids(node)}))"
        if t == "boolean" and self.raw(node).lower() in ("true", "false"):
            t = self.raw(node).lower()
        if t in ("true", "false"):
            p = node.parent.type
            if p in ("return_statement", "assignment_expression", "argument_list", "argument"):
                new = "false" if t == "true" else "true"
                n = self.add(node, new, new)
                if n:
                    return f"(MUT({n}) ? {new} : {t})"
            return self.raw(node)
        if t in ("call_expression", "function_call_expression") and SKIP_CALLS.match(self.raw(node)):
            return self.raw(node)
        return self.kids(node) if node.children else self.raw(node)

    def run(self, parser):
        root = parser.parse(self.src).root_node
        out, pos = [], 0

        def bodies(node):
            for c in node.children:
                if c.type == "function_definition" and not c.has_error or c.type == "function_definition" and c.child_by_field_name("body"):
                    b = c.child_by_field_name("body")
                    if b is not None and "constexpr" not in self.raw(c)[:60]:
                        yield b
                elif c.type not in ("preproc_def", "preproc_function_def"):
                    yield from bodies(c)
        for b in bodies(root):
            out += [self.src[pos:b.start_byte].decode(), self.render(b)]
            pos = b.end_byte
        out.append(self.src[pos:].decode())
        if self.php:  # the function goes before the file's first line, on that line
            return PHP_HEADER.replace("\n", " ") + "".join(out)
        return '#include "fpp_mutants.h"\n#line 1\n' + "".join(out)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("tree")
    p.add_argument("out")
    p.add_argument("files", nargs="+")
    p.add_argument("--drop", help="a failed build's log: leave out the mutants on the lines it has errors for")
    o = p.parse_args()
    cpp = tree_sitter.Parser(tree_sitter.Language(tree_sitter_cpp.language()))
    php = tree_sitter.Parser(tree_sitter.Language(tree_sitter_php.language_php()))
    dropped = set()
    if os.path.exists(o.out + ".dropped"):
        dropped = set(json.load(open(o.out + ".dropped")))
    if o.drop:
        bad = {(m[0], int(m[1])) for m in re.findall(r"^(?:In file included from )?([\w./-]+\.cpp):(\d+):\d+: (?:fatal )?error", open(o.drop).read(), re.M)}
        before = len(dropped)
        for m in json.load(open(o.out)):
            if any(m["file"].endswith("/" + f.lstrip("./")) and m["line"] <= n <= m["end"] and m["end"] - m["line"] < 12 for f, n in bad):
                dropped.add(m["key"])
        print(f"{len(bad)} lines with errors, {len(dropped) - before} more mutants dropped")
        json.dump(sorted(dropped), open(o.out + ".dropped", "w"))
    mutants, n = [], 0
    with open(os.path.join(o.tree, "src", "fpp_mutants.h"), "w") as f:
        f.write(HEADER)
    for path in o.files:
        full = os.path.join(o.tree, path)
        if not os.path.exists(full + ".orig"):
            os.rename(full, full + ".orig")
        src = File(path, open(full + ".orig", "rb").read(), n, dropped)
        text = src.run(php if src.php else cpp)
        with open(full, "w") as f:
            f.write(text)
        mutants += src.mutants
        n = src.n
        print(path, len(src.mutants))
    json.dump(mutants, open(o.out, "w"), indent=0)


if __name__ == "__main__":
    main()
