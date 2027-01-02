#!/usr/bin/env python3
"""Run the web specs against the PHP mutants scripts/mutants.py made.

    scripts/mutate-web.py baseline TREE MUTANTS.json WORKDIR [-j N] SPEC...
    scripts/mutate-web.py run      TREE MUTANTS.json WORKDIR [-j N] [--budget S] [--sample N] [--only ID,...]

As scripts/mutate-run.py (whose `report` shows these results too), with a
player from `run-web.sh --serve` per worker and whole spec files in place of
tests. FPP and REF say what the players serve (default ../fpp, origin/master),
which has to be what TREE was exported from; TREE's mutated PHP is copied over
it. A mutant can leave a player broken for the next one, so a spec that fails
has to pass with the mutant off and fail again with it on; a player that fails
with it off is replaced.
"""
import argparse
import collections
import json
import os
import re
import signal
import subprocess
import threading
import time
import queue
import random
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class Player:
    def __init__(self, o, n):
        self.o, self.n, self.port = o, n, 8200 + n
        self.art = os.path.join(o.workdir, f"player{n}")
        self.up()

    def up(self):
        os.makedirs(self.art, exist_ok=True)
        log = os.path.join(self.art + ".log")
        self.proc = subprocess.Popen(
            ["./run-web.sh", "--fpp", os.environ.get("FPP", "../fpp"), "--ref", os.environ.get("REF", "origin/master"),
             "--flavor", "optimized", "--port", str(self.port), "--artifacts", self.art, "--serve"],
            cwd=HERE, stdout=open(log, "w"), stderr=subprocess.STDOUT, start_new_session=True)
        end = time.time() + 900
        while not (m := re.search(r"FPP_TESTS_WEB_CONTAINER=(\S+)", open(log).read())):
            if self.proc.poll() is not None or time.time() > end:
                raise RuntimeError(f"no player: {open(log).read()[-800:]}")
            time.sleep(1)
        self.name = m.group(1)
        self.playwright(["tests/initial-setup.setup.ts"], project="setup")
        for f in self.o.php:
            subprocess.run(["docker", "cp", "-q", os.path.join(self.o.tree, f), f"{self.name}:/opt/fpp/{f}"], check=True)
        time.sleep(3)  # opcache looks at a file's time every 2 s

    def down(self):
        os.killpg(self.proc.pid, signal.SIGINT)
        try:
            self.proc.wait(60)
        except subprocess.TimeoutExpired:
            os.killpg(self.proc.pid, signal.SIGKILL)
            subprocess.run(["docker", "rm", "-f", self.name], capture_output=True)

    def sh(self, script):
        return subprocess.run(["docker", "exec", self.name, "sh", "-c", script], capture_output=True, text=True).stdout

    def playwright(self, specs, project="chromium-light", stop=True, timeout=600):
        """{test: (outcome, message)}, seconds; None when the run died."""
        junit = os.path.join(self.art, "junit.xml")
        if os.path.exists(junit):
            os.unlink(junit)
        env = dict(os.environ, PLAYWRIGHT_BASE_URL=f"http://127.0.0.1:{self.port}",
                   FPP_TESTS_WEB_ARTIFACTS=self.art, FPP_TESTS_WEB_CONTAINER=self.name)
        start = time.time()
        try:
            subprocess.run(["npx", "playwright", "test", *specs, "--no-deps", "--project", project, "--trace", "off",
                            *(["-x"] if stop else [])], cwd=os.path.join(HERE, "web"), env=env,
                           capture_output=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            return None, time.time() - start
        if not os.path.exists(junit):
            return None, time.time() - start
        res = {}
        for t in ET.parse(junit).getroot().iter("testcase"):
            # an exception a test throws, such as JSON.parse's, is an <error>
            bad = t.find("failure") if t.find("failure") is not None else t.find("error")
            res[f"web/tests/{t.get('classname')}::{t.get('name')}"] = (
                "failed" if bad is not None else "skipped" if t.find("skipped") is not None else "passed",
                re.sub(r"\x1b\[[0-9;]*m", "", bad.text or "")[:500] if bad is not None else "")
        return res, time.time() - start

    def mutant(self, n):
        self.sh(f"echo {n} > /tmp/fpp_mutant")


def workers(o, items, work):
    todo = queue.Queue()
    for i in items:
        todo.put(i)

    def loop(n):
        time.sleep(0 if n == 0 else 20 + 4 * n)  # the first builds what the others use
        player = Player(o, n)
        try:
            while True:
                try:
                    item = todo.get_nowait()
                except queue.Empty:
                    return
                work(player, item)
        finally:
            player.down()
    threads = [threading.Thread(target=loop, args=(n,)) for n in range(o.j)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()


def spec_of(test):
    return "tests/" + re.sub(r"^web/tests/", "", test.split("::")[0]).split("/")[-1]


def baseline(o):
    lock, specs, reach = threading.Lock(), {}, collections.defaultdict(list)

    def work(p, spec):
        spec = "tests/" + os.path.basename(spec)
        p.mutant(0)
        p.sh("rm -f /tmp/fpp_mutant_reach; : > /tmp/fpp_mutant_reach; chmod 666 /tmp/fpp_mutant_reach")
        res, secs = p.playwright([spec], stop=False)
        ids = set(p.sh("cat /tmp/fpp_mutant_reach; rm -f /tmp/fpp_mutant_reach").split())
        bad = [f"{t}: {r[1][:200]!r}" for t, r in (res or {}).items() if r[0] == "failed"]
        with lock:
            print(spec, collections.Counter(r[0] for r in (res or {}).values()) or "no result", round(secs), len(ids), *bad, sep="  ", flush=True)
            if res and not bad and any(r[0] == "passed" for r in res.values()):
                specs[spec] = secs
                for n in ids:
                    reach[n].append(spec)
    workers(o, o.specs, work)
    json.dump({"specs": specs, "reach": reach}, open(os.path.join(o.workdir, "baseline.json"), "w"), indent=0)


def run(o, mutants):
    base = json.load(open(os.path.join(o.workdir, "baseline.json")))
    results = os.path.join(o.workdir, "results.jsonl")
    done = [json.loads(x) for x in open(results)] if os.path.exists(results) else []
    have = {r["id"] for r in done}
    only = {int(i) for i in o.only.split(",")} if o.only else None
    kills = [(r["file"], r["line"], spec_of(r["by"])) for r in done if r["status"] == "killed"]
    depth = collections.defaultdict(collections.Counter)  # file -> how many of its mutants a spec reaches
    for m in mutants:
        depth[m["file"]].update(base["reach"].get(str(m["id"]), []))
    if o.sample:  # the same ones each time, so that a run can go on
        keep = {m["id"] for m in random.Random(1).sample(mutants, min(o.sample, len(mutants)))}
        mutants = [m for m in mutants if m["id"] in keep]
    todo = [m for m in mutants if (m["id"] in only if only else m["id"] not in have)]
    lock = threading.Lock()

    def save(m, **res):
        with lock:
            with open(results, "a") as f:
                f.write(json.dumps({**m, **res}) + "\n")
            if res["status"] == "killed":
                kills.append((m["file"], m["line"], spec_of(res["by"])))

    def work(p, m):
        reach = base["reach"][str(m["id"])]
        with lock:
            near = collections.Counter(s for f, line, s in kills if f == m["file"] and abs(line - m["line"]) <= 40)
        pick, spent, flaky = [], 0, []
        for s in sorted(reach, key=lambda s: (-min(near[s], 3), -depth[m["file"]][s] / (base["specs"][s] + 3))):
            if o.budget and pick and spent + base["specs"][s] > o.budget:
                continue
            pick.append(s)
            spent += base["specs"][s]
        # a spec at a time: most mutants go at the first, and playwright would sort them its own way
        for i, s in enumerate(pick):
            limit = int(base["specs"][s] * 4 + 90)
            p.mutant(m["id"])
            res, _ = p.playwright([s], timeout=limit)
            bad = [(t, r[1]) for t, r in (res or {"hung": ("failed", "the run hung")}).items() if r[0] == "failed"]
            if not bad:
                continue
            p.mutant(0)
            ok, _ = p.playwright([s], timeout=limit)
            if ok is None or any(r[0] == "failed" for r in ok.values()):
                p.down()
                p.up()
            p.mutant(m["id"])
            again, _ = p.playwright([s], timeout=limit)
            if again is None or any(r[0] == "failed" for r in again.values()):
                by = bad[0][0] if "::" in bad[0][0] else s
                save(m, status="killed", by=by, message=bad[0][1], tests=len(reach), flaky=flaky)
                return
            flaky.append(s)
        p.mutant(0)
        save(m, status="survived", tests=len(reach), unrun=len(reach) - len(pick), flaky=flaky)
    for m in todo:
        if str(m["id"]) not in base["reach"]:
            save(m, status="unreached")
    workers(o, [m for m in todo if str(m["id"]) in base["reach"]], work)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("what", choices=["baseline", "run"])
    p.add_argument("tree")
    p.add_argument("mutants")
    p.add_argument("workdir")
    p.add_argument("specs", nargs="*")
    p.add_argument("-j", type=int, default=6)
    p.add_argument("--budget", type=int, default=240)
    p.add_argument("--sample", type=int, default=0, help="only this many of the mutants, picked at random")
    p.add_argument("--only")
    o = p.parse_args()
    o.tree, o.workdir = os.path.abspath(o.tree), os.path.abspath(o.workdir)
    os.makedirs(o.workdir, exist_ok=True)
    mutants = json.load(open(o.mutants))
    o.php = sorted({m["file"] for m in mutants})
    if o.what == "baseline":
        baseline(o)
    else:
        run(o, mutants)


if __name__ == "__main__":
    main()
