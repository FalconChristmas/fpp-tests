"""What FPP's update and version-switch scripts report when part of the run
fails: a config upgrade step (upgrade/<n>/upgrade.sh), the git switch itself,
or the build. The pages that run them, the update log and MultiSync all go by
the exit status and the closing lines.

Each runs in the fppinit sandbox (fppinit.py) against an FPP checkout made in
the media directory with a local origin (test_git_update_scripts.py's), never
/opt/fpp, and with no network. The pages' half is update-results.spec.ts.

The fixes: 50744dbaa (git_pull, upgrade_FPP), d7bf247ec (git_checkout_version),
f0bd2b80c (git_branch).
"""

import os

import pytest

from fppinit import fppinit  # noqa: F401 -- the fixture
from test_git_update_scripts import REACHABLE, gitout, in_sandbox_git, pull_checkout, with_identity
from test_script_arguments import MAKEFILE, checkout_with_src, head, made, run_script
from test_system_scripts import git, upgrade_fpp

CONFIG_VERSION = "/etc/fpp/config_version"
STEP_FAILED = "ERROR: a configuration step failed"
BROKEN_MAKEFILE = MAKEFILE + "\t@false\n"


def commit_on(sb, branch, files, message="fpp-tests"):
    """A commit on origin's `branch` (made if new) holding `files`, on top of
    the checkout's own v1, src/ included. Returns the commit."""
    work = os.path.join(sb.media, "tmp", "work")
    in_sandbox_git(sb, "push", "-q", "origin", "v1:refs/heads/fpp-tests-base")
    git("fetch", "-q", "origin", cwd=work)
    git("checkout", "-q", "-B", "fpp-tests-work", "origin/fpp-tests-base", cwd=work)
    for path, (content, mode) in files.items():
        path = os.path.join(work, path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(content)
        os.chmod(path, mode)
    git("add", "-A", cwd=work)
    git("commit", "-q", "--allow-empty", "-m", message, cwd=work)
    git("push", "-q", "-f", "origin", f"HEAD:{branch}", cwd=work)
    return head(work)


def step(status):
    """Config upgrade step 901, which exits `status`; the box is at 900."""
    return {"upgrade/901/upgrade.sh": (f"#!/bin/bash\necho 'fpp-tests: step 901 ran'\nexit {status}\n", 0o755)}


def at_config_900(sb):
    sb.root_file(CONFIG_VERSION, "900\n")


def origin_v1(sb, files):
    """git_pull's checkout, with a new commit holding `files` on origin's v1."""
    fpp, _ = pull_checkout(sb)
    with_identity(fpp)
    new = commit_on(sb, "v1", files)
    sb.root_file("/usr/bin/curl", REACHABLE)
    at_config_900(sb)
    return fpp, new


def origin_v2(sb, files):
    """A checkout on v1 whose origin has a v2 holding `files`, fetched as the
    background git_fetch has by the time a branch is picked."""
    fpp = checkout_with_src(sb)
    with_identity(fpp)
    new = commit_on(sb, "v2", files)
    in_sandbox_git(sb, "fetch", "-q", "origin")
    at_config_900(sb)
    return fpp, new


def on(fpp):
    return gitout(fpp, "rev-parse", "--abbrev-ref", "HEAD")


def pr_refspecs(fpp, remote="origin"):
    return [s for s in gitout(fpp, "config", "--get-all", f"remote.{remote}.fetch").split("\n") if "refs/pull/" in s]


# --- a config upgrade step that fails

def test_an_update_whose_config_step_fails_exits_5(fppinit):
    """git_pull whose config upgrade step fails still builds the new code,
    then exits 5 and says so after the build, and leaves the config version
    where it was so that the next update runs the step again.

    Regression: upgrade_config's status was ignored: the update ended
    "Upgrade Complete" with that step and every later one not applied."""
    fpp, new = origin_v1(fppinit, step(1))
    r, out = run_script(fppinit, "git_pull")
    assert head(fpp) == new, out[-3000:]
    assert "fpp-tests: step 901 ran" in out, out[-3000:]
    assert made(fppinit) != [], f"the new code was not built:\n{out[-3000:]}"
    assert out.rfind(STEP_FAILED) > out.rfind("Building FPP") > -1, f"not said after the build:\n{out[-3000:]}"
    assert r.returncode == 5, f"exited {r.returncode}:\n{out[-3000:]}"
    assert fppinit.written(CONFIG_VERSION) in (None, "900\n")


def test_an_update_whose_config_step_works_exits_0(fppinit):
    """The control for the test above: the step is applied, the config
    version moves on, and git_pull exits 0."""
    fpp, new = origin_v1(fppinit, step(0))
    r, out = run_script(fppinit, "git_pull")
    assert head(fpp) == new and "fpp-tests: step 901 ran" in out, out[-3000:]
    assert STEP_FAILED not in out, out[-3000:]
    assert r.returncode == 0, f"exited {r.returncode}:\n{out[-3000:]}"
    assert fppinit.written(CONFIG_VERSION) == "901\n"


def test_an_update_whose_step_and_build_fail_names_both(fppinit):
    """When the build fails too, git_pull exits 3 as for any failed build,
    but the closing lines name the config step as well: it may be why."""
    fpp, new = origin_v1(fppinit, {**step(1), "src/Makefile": (BROKEN_MAKEFILE, 0o644)})
    r, out = run_script(fppinit, "git_pull")
    assert "ERROR: build failed" in out, out[-3000:]
    assert out.rfind(STEP_FAILED) > out.rfind("Building FPP") > -1, f"the step isn't named after the build:\n{out[-3000:]}"
    assert r.returncode == 3, f"exited {r.returncode}:\n{out[-3000:]}"


def test_an_upgrade_whose_config_step_fails_exits_5(fppinit):
    """upgrade_FPP (a release upgrade) likewise, and it still asks for the
    reboot that starts the new version."""
    fpp, new = origin_v2(fppinit, step(1))
    r = upgrade_fpp(fppinit, "v2")
    out = r.stdout + r.stderr
    assert head(fpp) == new and "fpp-tests: step 901 ran" in out, out[-3000:]
    assert STEP_FAILED in out and "Please reboot" in out, out[-3000:]
    assert r.returncode == 5, f"exited {r.returncode}:\n{out[-3000:]}"


@pytest.mark.parametrize("status, expected", [(1, 5), (0, 0)])
def test_a_branch_switch_reports_its_config_step(fppinit, status, expected):
    """git_branch to a branch with a config step to run exits 5 if the step
    fails, 0 if it works."""
    fpp, new = origin_v2(fppinit, step(status))
    r, out = run_script(fppinit, "git_branch", "v2")
    assert on(fpp) == "v2" and "fpp-tests: step 901 ran" in out, out[-3000:]
    assert (STEP_FAILED in out) == (status != 0), out[-3000:]
    assert r.returncode == expected, f"exited {r.returncode}:\n{out[-3000:]}"


@pytest.mark.parametrize("script", ["git_branch", "git_checkout_version"])
def test_a_switch_whose_build_fails_exits_3(fppinit, script):
    """A branch or version switch whose build fails is on the new code, and
    exits 3 as git_pull does, so that its page can say FPP may not run."""
    fpp, new = origin_v2(fppinit, {"src/Makefile": (BROKEN_MAKEFILE, 0o644)})
    fppinit.root_file("/etc/fpp/container", None)
    r, out = run_script(fppinit, script, "v2" if script == "git_branch" else new)
    assert head(fpp) == new and "ERROR: build failed" in out, out[-3000:]
    assert r.returncode == 3, f"exited {r.returncode}:\n{out[-3000:]}"


# --- a branch switch that fails

def test_a_failed_branch_switch_is_reported(fppinit):
    """git_branch that can't fetch the branch (no network) rebuilds the one
    it is on, since the binaries are already gone, then says which branch
    that is and exits 1.

    Regression: git's status was ignored, and the switch exited 0."""
    fpp, _ = origin_v2(fppinit, {})
    git("remote", "set-url", "origin", "/fpp-tests-no-such-origin.git", cwd=fpp)
    r, out = run_script(fppinit, "git_branch", "v2")
    assert on(fpp) == "v1", out[-3000:]
    assert "make clean" in made(fppinit) and len(made(fppinit)) > 1, f"not rebuilt: {made(fppinit)}\n{out[-3000:]}"
    assert "could not switch to 'v2'.  FPP is now on v1." in out, out[-3000:]
    assert r.returncode == 1, f"exited {r.returncode}:\n{out[-3000:]}"


def test_a_submodule_that_cannot_be_fetched_does_not_fail_a_branch_switch(fppinit):
    """git_branch to a branch whose submodule can't be cloned is on the
    branch, and exits 0: only the Pi builds the submodules, and there the
    build says if one it needs is missing."""
    fpp = checkout_with_src(fppinit)
    commit_on(fppinit, "v2", {".gitmodules": (
        '[submodule "external"]\n\tpath = external\n\turl = /fpp-tests-no-such-module.git\n', 0o644)})
    work = os.path.join(fppinit.media, "tmp", "work")
    git("update-index", "--add", "--cacheinfo", f"160000,{head(work)},external", cwd=work)
    git("commit", "-q", "-m", "submodule", cwd=work)
    git("push", "-q", "origin", "HEAD:v2", cwd=work)
    in_sandbox_git(fppinit, "fetch", "-q", "origin")
    r, out = run_script(fppinit, "git_branch", "v2")
    # The control: the submodule was tried, and failed.
    assert "fpp-tests-no-such-module" in out, out[-3000:]
    assert on(fpp) == "v2", out[-3000:]
    assert "FAILED" not in out and r.returncode == 0, f"exited {r.returncode}:\n{out[-3000:]}"


@pytest.mark.parametrize("start, remote", [("v1", None), ("pr-7", "origin"), ("pr-7", "fork")])
def test_a_switch_to_a_pr_that_does_not_exist_leaves_fetches_working(fppinit, start, remote):
    """git_branch to a mistyped PR fails without leaving that PR's refspec
    behind, and a PR branch it is still on keeps its own, on its own remote.

    Regression: the refspec stayed, and with no such ref on the remote every
    later fetch, so every update, failed.  Then a PR from a fork's remote had
    its refspec moved to origin, which fetched origin's PR of that number."""
    fpp = checkout_with_src(fppinit)
    with_identity(fpp)
    commit_on(fppinit, "refs/pull/7/head", {})
    if remote == "fork":
        git("remote", "add", "fork", gitout(fpp, "remote", "get-url", "origin"), cwd=fpp)
    if start != "v1":
        r, out = run_script(fppinit, "git_branch", start, remote)
        assert on(fpp) == start and r.returncode == 0, out[-3000:]
    r, out = run_script(fppinit, "git_branch", "pr-99")
    assert r.returncode == 1 and on(fpp) == start, f"exited {r.returncode}:\n{out[-3000:]}"
    for rem in ["origin", "fork"] if remote == "fork" else ["origin"]:
        assert pr_refspecs(fpp, rem) == ([f"+refs/pull/7/head:refs/remotes/{rem}/pull/7/head"] if rem == remote else []), rem
    in_sandbox_git(fppinit, "fetch", "-p", "-P", remote or "origin")
    if start != "v1":
        assert gitout(fpp, "rev-parse", "--abbrev-ref", "pr-7@{u}") == f"{remote}/pull/7/head"


# --- the changelog page's version switches (git_checkout_version)

def with_binaries(fpp):
    """An fppd that passes for a built one (fppdBinaryValid)."""
    with open(os.path.join(fpp, "src", "fppd"), "wb") as f:
        f.write(b"\x7fELF fpp-tests")
    os.chmod(os.path.join(fpp, "src", "fppd"), 0o755)


@pytest.mark.parametrize("built", [True, False])
def test_a_refused_version_switch_is_reported(fppinit, built):
    """git_checkout_version to a commit git refuses to check out (a local
    edit in the way) exits 1 and names the branch it is still on. The
    binaries still match, so they are kept; without any it rebuilds.

    Regression: the status was ignored: it cleaned and rebuilt the same
    code, exited 0, and the page said "Switch complete"."""
    fpp, new = origin_v2(fppinit, {"README": ("v2\n", 0o644)})
    fppinit.root_file("/etc/fpp/container", None)
    with open(os.path.join(fpp, "README"), "w") as f:
        f.write("a local edit\n")
    if built:
        with_binaries(fpp)
    r, out = run_script(fppinit, "git_checkout_version", new)
    assert on(fpp) == "v1", out[-3000:]
    assert f"could not switch to '{new}'.  FPP is now on v1." in out, out[-3000:]
    assert ("make clean" in made(fppinit)) == (not built), f"{made(fppinit)}\n{out[-3000:]}"
    assert r.returncode == 1, f"exited {r.returncode}:\n{out[-3000:]}"


def test_update_to_latest_that_cannot_fetch_says_so(fppinit):
    """"Update to Latest" (git_checkout_version HEAD) from an older commit,
    with no network, is back on its branch but not updated: it rebuilds,
    says it could not update, and exits 1."""
    fpp, _ = origin_v2(fppinit, {})
    fppinit.root_file("/etc/fpp/container", None)
    r, out = run_script(fppinit, "git_checkout_version", gitout(fpp, "rev-parse", "HEAD~1"))
    # HEAD~1 has no src/; the build fails, the checkout is what matters here.
    assert on(fpp) == "HEAD", out[-3000:]
    os.makedirs(os.path.join(fpp, "src"), exist_ok=True)
    git("remote", "set-url", "origin", "/fpp-tests-no-such-origin.git", cwd=fpp)
    r, out = run_script(fppinit, "git_checkout_version", "HEAD")
    assert on(fpp) == "v1", out[-3000:]
    assert "could not update v1 to the latest version.  FPP is now on v1." in out, out[-3000:]
    assert "make optimized" in made(fppinit), f"{made(fppinit)}\n{out[-3000:]}"
    assert r.returncode == 1, f"exited {r.returncode}:\n{out[-3000:]}"


@pytest.mark.parametrize("status, expected", [(0, 0), (1, 5)])
def test_update_to_latest_runs_the_config_steps(fppinit, status, expected):
    """"Update to Latest" runs the config steps the new code brings, and
    exits 5 if one fails.

    Regression: it never ran upgrade_config, so the new code ran on the old
    config until the next ordinary update."""
    fpp, _ = origin_v2(fppinit, {})
    fppinit.root_file("/etc/fpp/container", None)
    new = commit_on(fppinit, "v1", step(status))
    r, out = run_script(fppinit, "git_checkout_version", "HEAD")
    assert head(fpp) == new and on(fpp) == "v1", out[-3000:]
    assert "fpp-tests: step 901 ran" in out, f"the config step did not run:\n{out[-3000:]}"
    assert "make optimized" in made(fppinit), f"{made(fppinit)}\n{out[-3000:]}"
    assert (STEP_FAILED in out) == (status != 0), out[-3000:]
    assert r.returncode == expected, f"exited {r.returncode}:\n{out[-3000:]}"
