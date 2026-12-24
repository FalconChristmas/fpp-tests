"""The files a build makes from the tree itself -- the version (fppversion.c,
fppversion_defines.h, www/fppversion.php) and the constants the web UI takes
from the C++ headers (www/fppdefines.php) -- made by make in a copy of the
tree's src/, with nothing compiled."""

import os
import shutil
import subprocess

import pytest

from test_pch_makefile import make, src  # noqa: F401  (src is a fixture)


@pytest.fixture
def version_src(src):  # noqa: F811
    """src/ with an empty www/ beside it, and nothing the build made in it."""
    if not shutil.which("php"):
        pytest.skip("no php-cli")
    (src.parent / "www").mkdir()
    for name in ("fppversion.c", "fppversion_defines.h"):
        (src / name).unlink(missing_ok=True)
    return src


def checkout(src, version):  # noqa: F811
    """The tree is now at another commit, as an export records it."""
    (src / "EXPORTED_VERSION").write_text(f"SOURCE_VERSION={version}\nBRANCH=fpp-tests\n")


def build(src, *targets):  # noqa: F811
    r = make(src, *targets)
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    return r.stdout


def test_the_version_follows_the_checkout_on_every_make(version_src):
    """A make after the tree moved to another commit writes the new version
    into all three version files; one with nothing new leaves them untouched,
    so nothing that uses them is rebuilt.

    Regression: 7f259eff1. They were made only when fppversion.sh changed, so
    after a pull and a make FPP went on showing the old version.
    """
    files = [version_src / "fppversion.c", version_src / "fppversion_defines.h",
             version_src.parent / "www" / "fppversion.php"]
    checkout(version_src, "10.5-1-gaaaaaaaaa")
    build(version_src, "fppversion.c")
    for f in files:
        assert "10.5-1-gaaaaaaaaa" in f.read_text(), f"{f.name}: the control, a first build"

    checkout(version_src, "10.6-2-gbbbbbbbbb")
    build(version_src, "fppversion.c")
    for f in files:
        assert "10.6-2-gbbbbbbbbb" in f.read_text(), f"{f.name} still has the old version"

    for f in files:
        os.utime(f, (1_000_000_000, 1_000_000_000))
    build(version_src, "fppversion.c")
    assert [f.name for f in files if f.stat().st_mtime != 1_000_000_000] == [], "rewritten with nothing new"


def test_a_deleted_version_file_is_made_again_by_its_full_path(version_src):
    """The .d files name fppversion.c by its full path, so make has to know
    how to make it under that name too.

    Regression: 7f259eff1. Deleting fppversion.c to refresh the version left
    the next make with "No rule to make target '.../fppversion.c'".
    """
    checkout(version_src, "10.6-2-gbbbbbbbbb")
    build(version_src, f"{version_src}/fppversion.c")
    assert "10.6-2-gbbbbbbbbb" in (version_src / "fppversion.c").read_text()


def test_fppdefines_is_generated_where_php_has_short_tags_off(version_src, tmp_path, monkeypatch):
    """www/fppdefines.php is the generator's output, a file that defines
    FPPD_MAX_CHANNELS on its own with no src/ to read, also with a PHP whose
    command line has short tags off (macOS's Homebrew php).

    Regression: b315d4996. The generator starts with "<?", so such a PHP
    printed it unrun, and the web UI got the generator itself: with no
    src/Sequence.h beside it the Testing page died on FPPD_MAX_CHANNELS.
    """
    real = shutil.which("php")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    # The options of the caller come after, and the last one given counts.
    (bindir / "php").write_text(f'#!/bin/sh\nexec {real} -d short_open_tag=0 "$@"\n')
    (bindir / "php").chmod(0o755)
    monkeypatch.setenv("PATH", f"{bindir}:{os.environ['PATH']}")
    checkout(version_src, "10.6-2-gbbbbbbbbb")
    build(version_src, "fppversion.c")

    alone = tmp_path / "alone" / "www"
    alone.mkdir(parents=True)
    shutil.copy(version_src.parent / "www" / "fppdefines.php", alone)
    r = subprocess.run([real, "-d", "short_open_tag=1", "-r",
                        'include "fppdefines.php"; echo "\\n@@", defined("FPPD_MAX_CHANNELS") ? FPPD_MAX_CHANNELS : "undefined";'],
                       capture_output=True, text=True, timeout=60, cwd=alone)
    value = r.stdout.rsplit("@@", 1)[-1]
    assert value.isdigit() and int(value) > 0, r.stdout[-1500:] + r.stderr[-1500:]
