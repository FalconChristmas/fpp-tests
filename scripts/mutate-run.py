#!/usr/bin/env python3
"""Run the scenarios against the mutants scripts/mutants.py built into a tree.

    scripts/mutate-run.py baseline TREE MUTANTS.json WORKDIR [-j N] SCENARIO-FILE...
    scripts/mutate-run.py run      TREE MUTANTS.json WORKDIR [-j N] [--budget S] [--sample N] [--only ID,...]
    scripts/mutate-run.py report   TREE MUTANTS.json WORKDIR

baseline runs the scenarios with every mutant off, noting which pass, how long
each takes and which mutants it reaches (baseline.json). run then tries each
mutant against the tests that reach it, the likeliest first (those that killed
a mutant nearby, then those that use most of the file), until one fails, passes with the
mutant off and fails again: anything else is a flaky test, not a kill. --budget is how many seconds of tests a
mutant gets (default 240; 0 for all that reach it). The results are in
results.jsonl, one line a mutant: killed (by which test), survived (with how
many tests were left unrun) or unreached; a run goes on where the last ended.

Each worker is one container on a network of its own, and they share the tree,
so nothing is compiled. Start a few at a time on a host short of memory.
"""
import argparse
import collections
import glob
import json
import os
import queue
import random
import subprocess
import tempfile
import threading
import time
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGE = "fpp-tests-env"
OFFLINE = ["--add-host=" + h + ":127.0.0.1" for h in (
    "fppstats.falconchristmas.com", "crashes.falconplayer.com", "github.com", "www.github.com",
    "api.github.com", "codeload.github.com", "raw.githubusercontent.com", "objects.githubusercontent.com")]


class Box:
    """A container that stays up, for one worker's pytest runs."""

    def __init__(self, tree, workdir, n):
        self.name = f"fpp-tests-mutate-{os.getpid()}-{n}"
        self.art = os.path.join(workdir, f"box{n}")
        os.makedirs(self.art, exist_ok=True)
        fd, self.root = tempfile.mkstemp(dir=workdir, prefix="media-root.")
        os.close(fd)
        subprocess.run(["docker", "network", "create", "--label", "fpp-tests", self.name], capture_output=True, check=True)
        subprocess.run(["docker", "run", "-d", "--rm", "--init", "--name", self.name, "--network", self.name,
                        "--ulimit", "nofile=1048576:1048576", *OFFLINE,
                        "-v", f"{tree}:/work/mut", "-v", f"{HERE}:/tests:ro", "-v", f"{self.art}:/artifacts",
                        "-v", f"{self.root}:/work/mut/www/media_root.txt",
                        "-e", "FPP_TREE=/work/mut", "-e", "FPP_FLAVOR=optimized",
                        "--cap-add", "SYS_PTRACE", "--cap-add", "SYS_NICE", "--cap-add", "NET_ADMIN", "--cap-add", "SYS_ADMIN",
                        "--security-opt", "apparmor=unconfined", "--tmpfs", "/tmp:rw,exec,nosuid,size=4g",
                        IMAGE, "sleep", "infinity"], capture_output=True, check=True)
        # as run.sh: what fppd writes in www/ stays in this container
        self.sh("python3 /tests/scripts/net_guard.py install && mkdir -p /tmp/w/u /tmp/w/w && mount -t overlay overlay "
                "-o lowerdir=/work/mut/www,upperdir=/tmp/w/u,workdir=/tmp/w/w /work/mut/www")

    def sh(self, script, timeout=None, env=()):
        cmd = ["docker", "exec", *[a for e in env for a in ("-e", e)], self.name, "sh", "-c", script]
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
            return r.returncode, r.stdout + r.stderr
        except subprocess.TimeoutExpired:
            return 124, ""

    def pytest(self, tests, env=(), timeout=900, stop=True):
        """{test: (outcome, seconds, message)} for those that ran."""
        junit = os.path.join(self.art, "junit.xml")
        with open(os.path.join(self.art, "args"), "w") as f:
            f.write("\n".join(tests))
        self.sh("rm -f /artifacts/junit.xml")
        rc, out = self.sh(f"cd /tests && timeout -k 10 {timeout} python3 -m pytest -p no:cacheprovider -q {'-x' if stop else ''} "
                          "--junitxml=/artifacts/junit.xml @/artifacts/args > /artifacts/out.log 2>&1", timeout + 60, env)
        # whatever a failed or killed test left running goes, or the next mutant meets it
        self.sh("pkill -9 -x fppd; pkill -9 -f '[p]ytest'; find /tmp -mindepth 1 -maxdepth 1 ! -name w -mmin +1 -exec rm -rf {} + 2>/dev/null; chmod -R a+rwX /artifacts")
        if rc in (124, 137) or not os.path.exists(junit):
            return None
        res = {}
        for t in ET.parse(junit).getroot().iter("testcase"):
            bad = t.find("failure") if t.find("failure") is not None else t.find("error")
            what = "failed" if bad is not None else "skipped" if t.find("skipped") is not None else "passed"
            node = "scenarios/" + t.get("classname", "").split(".")[-1] + ".py::" + t.get("name", "")
            if node in res and res[node][0] == "failed":
                continue
            res[node] = (what, float(t.get("time") or 0), (bad.get("message") or "")[:300] if bad is not None else "")
        return res

    def close(self):
        subprocess.run(["docker", "rm", "-f", self.name], capture_output=True)
        subprocess.run(["docker", "network", "rm", self.name], capture_output=True)
        os.unlink(self.root)


def workers(tree, workdir, j, items, work):
    todo = queue.Queue()
    for i in items:
        todo.put(i)

    def loop(n):
        time.sleep(3 * n)
        if todo.empty():
            return
        box = Box(tree, workdir, n)
        try:
            while True:
                try:
                    item = todo.get_nowait()
                except queue.Empty:
                    return
                work(box, item)
        finally:
            box.close()
    threads = [threading.Thread(target=loop, args=(n,)) for n in range(j)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()


def baseline(o):
    lock, tests, reach = threading.Lock(), {}, collections.defaultdict(list)
    for f in glob.glob(os.path.join(o.workdir, "box*", "reach")):
        os.unlink(f)

    def work(box, path):
        res = box.pytest([path], ["FPP_MUTANT_REACH=/artifacts/reach"], 1800, stop=False)
        with lock:
            print(path, collections.Counter(r[0] for r in (res or {}).values()) or "no result", flush=True)
            tests.update(res or {})
    workers(o.tree, o.workdir, o.j, o.scenarios, work)
    for f in glob.glob(os.path.join(o.workdir, "box*", "reach")):
        for line in open(f, errors="replace"):
            test, _, n = line.rstrip("\n").rpartition("\t")
            if n.isdigit() and tests.get(test, ("",))[0] == "passed":
                reach[n].append(test)
    json.dump({"tests": tests, "reach": {n: sorted(set(t)) for n, t in reach.items()}},
              open(os.path.join(o.workdir, "baseline.json"), "w"), indent=0)
    print("not passing:", *[f"{t}: {r[2][:150]!r}" for t, r in tests.items() if r[0] == "failed"], sep="\n  ")


def run(o, mutants):
    base = json.load(open(os.path.join(o.workdir, "baseline.json")))
    results = os.path.join(o.workdir, "results.jsonl")
    done = [json.loads(x) for x in open(results)] if os.path.exists(results) else []
    have = {r["id"] for r in done}
    only = {int(i) for i in o.only.split(",")} if o.only else None
    kills = collections.defaultdict(list)  # file -> [(line, test)]
    for r in done:
        if r["status"] == "killed" and r.get("by"):
            kills[r["file"]].append((r["line"], r["by"]))
    depth = collections.defaultdict(collections.Counter)  # file -> how many of its mutants a test reaches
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
            if res["status"] == "killed" and res.get("by"):
                kills[m["file"]].append((m["line"], res["by"]))

    def work(box, m):
        reach = base["reach"].get(str(m["id"]), [])
        with lock:
            near = collections.Counter(t for line, t in kills[m["file"]] if abs(line - m["line"]) <= 40)
        # Then those that get furthest into the file for their time, two to a
        # scenario file first: every test starts fppd, and the quickest do
        # little else.
        tests, seen = [], collections.Counter()
        for t in sorted(reach, key=lambda t: (-min(near[t], 3), -depth[m["file"]][t] / (base["tests"][t][1] + 1))):
            seen[t.split("::")[0]] += 1
            tests.append((0 if near[t] else (seen[t.split("::")[0]] + 1) // 2, t))
        tests = [t for _, t in sorted(tests, key=lambda x: x[0])]
        spent, pick = 0, []
        for t in tests:
            if o.budget and pick and spent + base["tests"][t][1] > o.budget:
                continue
            pick.append(t)
            spent += base["tests"][t][1] + 0.2
        env, flaky, ran = [f"FPP_MUTANT={m['id']}"], [], 0
        while pick:
            res = box.pytest(pick, env, int(spent * 3 + 120))
            if res is None:
                return save(m, status="killed", by="", message="the run hung or died", tests=len(reach))
            bad = [t for t, r in res.items() if r[0] == "failed"]
            if not bad:
                ran += len(res)
                break
            limit = int(base["tests"].get(bad[0], (0, 60))[1] * 3 + 120)
            off = box.pytest([bad[0]], [], limit)  # the host may just be slow
            again = box.pytest([bad[0]], env, limit)
            if off and all(r[0] != "failed" for r in off.values()) and (
                    again is None or any(r[0] == "failed" for r in again.values())):
                return save(m, status="killed", by=bad[0], message=res[bad[0]][2], flaky=flaky, tests=len(reach))
            flaky.append(bad[0])
            ran += len(res)
            pick = [t for t in pick if t not in res]
        save(m, status="survived", tests=len(reach), unrun=len(reach) - ran, flaky=flaky)
    for m in [m for m in todo if str(m["id"]) not in base["reach"]]:
        save(m, status="unreached")
    workers(o.tree, o.workdir, o.j, [m for m in todo if str(m["id"]) in base["reach"]], work)


def report(o):
    last = {}
    for x in open(os.path.join(o.workdir, "results.jsonl")):
        r = json.loads(x)
        last[r["id"]] = r
    for f, c in sorted(collections.Counter((r["file"], r["status"]) for r in last.values()).items()):
        print(*f, c)
    for r in sorted(last.values(), key=lambda r: (r["file"], r["line"], r["id"])):
        if r["status"] == "survived":
            old = " ".join(r["old"].split())[:110]
            print(f"{os.path.basename(r['file'])}:{r['line']} #{r['id']} {r['function'][-40:]} [{r['kind']}] {old}  ({r['tests']} tests, {r['unrun']} unrun)")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("what", choices=["baseline", "run", "report"])
    p.add_argument("tree")
    p.add_argument("mutants")
    p.add_argument("workdir")
    p.add_argument("scenarios", nargs="*")
    p.add_argument("-j", type=int, default=8)
    p.add_argument("--budget", type=int, default=240)
    p.add_argument("--sample", type=int, default=0, help="only this many of the mutants, picked at random")
    p.add_argument("--only", help="ids of mutants to try (again)")
    o = p.parse_args()
    o.tree, o.workdir = os.path.abspath(o.tree), os.path.abspath(o.workdir)
    os.makedirs(o.workdir, exist_ok=True)
    if o.what == "baseline":
        baseline(o)
    elif o.what == "run":
        run(o, json.load(open(o.mutants)))
    else:
        report(o)


if __name__ == "__main__":
    main()
