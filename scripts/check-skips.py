#!/usr/bin/env python3
"""Finds the scenarios a Docker run skipped for a reason nobody approved.

    scripts/check-skips.py JUNIT.xml FLAVOR [ALLOWED.tsv]

ALLOWED.tsv (scripts/allowed-skips.tsv) lists the reasons a scenario may skip
for, by flavor. Prints the others in Markdown, for the job summary, and exits
1 if there are any. An expected failure is not a skip. Exits 2 if the results
or the list can't be read, or name no test.
"""

import os
import re
import sys
import xml.etree.ElementTree as ET


def load(path, flavor):
    """The approved reasons for this flavor, as compiled patterns."""
    out = []
    with open(path) as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\n")
            if not line.strip() or line.startswith("#"):
                continue
            flavors, tab, reason = line.partition("\t")
            if not tab or not reason.strip():
                raise ValueError(f"{path}:{n}: not 'flavors<TAB>reason'")
            if flavors == "all" or flavor in flavors.split(","):
                out.append(re.compile(".*".join(map(re.escape, reason.split("*")))))
    return out


def unexpected(junit, allowed):
    """(tests in the run, {reason: [tests skipped for it]}) of the reasons not
    in `allowed`."""
    count, found = 0, {}
    for c in ET.parse(junit).getroot().iter("testcase"):
        count += 1
        skip = c.find("skipped")
        if skip is None or skip.get("type") == "pytest.xfail":
            continue
        reason = ((skip.get("message") or "").strip().splitlines() or ["(no reason given)"])[0]
        if not any(p.fullmatch(reason) for p in allowed):
            name = f"{c.get('classname', '').removeprefix('scenarios.')}::{c.get('name')}"
            found.setdefault(reason, []).append(name)
    return count, found


def main(argv):
    if len(argv) not in (3, 4):
        print(__doc__, file=sys.stderr)
        return 2
    path = argv[3] if len(argv) == 4 else os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                                       "allowed-skips.tsv")
    try:
        count, found = unexpected(argv[1], load(path, argv[2]))
    except (OSError, ET.ParseError, ValueError) as e:
        print(f"check-skips: {e}", file=sys.stderr)
        return 2
    if not count:
        print(f"check-skips: {argv[1]} names no test", file=sys.stderr)
        return 2
    if not found:
        return 0
    print(f"\n### {sum(map(len, found.values()))} tests skipped for a reason not in "
          "`scripts/allowed-skips.tsv`\n")
    print("A test that should run in Docker has stopped running, or a new one needs its reason listed.\n")
    print("| reason | tests |\n|---|---|")
    for reason, names in sorted(found.items(), key=lambda kv: -len(kv[1])):
        more = f" and {len(names) - 10} more" if len(names) > 10 else ""
        cell = ", ".join(f"`{n}`" for n in names[:10]) + more
        print("| " + " | ".join(x.replace("|", "\\|") for x in (reason, cell)) + " |")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
