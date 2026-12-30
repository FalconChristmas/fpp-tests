"""Many one-row overlay models at once for the WLED effects, and what each
of them sends: rows of strips side by side on one DDP output, a gap of dark
channels after every one."""

import time
import urllib.parse

from test_overlays import matrix, setup

GAP = 2  # pixels nothing may write to, after each strip


class Strips:
    """Strips of the given lengths (in pixels), named S0, S1, ..."""

    def __init__(self, lengths):
        self.lengths = list(lengths)
        self.starts = []
        at = 0
        for n in self.lengths:
            self.starts.append(at)
            at += (n + GAP) * 3
        self.channels = at
        self.descs = {}

    def setup(self, fppd):
        setup(fppd, [matrix(f"S{i}", start=s + 1, width=n, height=1)
                     for i, (s, n) in enumerate(zip(self.starts, self.lengths))], channels=self.channels)

    def of(self, frame, i):
        """Strip i's bytes in a frame."""
        return frame[self.starts[i]:self.starts[i] + self.lengths[i] * 3]

    def gaps(self, frame):
        """The channels between the strips."""
        return b"".join(frame[s + n * 3:s + (n + GAP) * 3] for s, n in zip(self.starts, self.lengths))

    def desc(self, fppd, name):
        if name not in self.descs:
            self.descs[name] = fppd.get("/overlays/effects/" + urllib.parse.quote(name))["args"]
        return self.descs[name]

    def run(self, fppd, i, name, sliders=None, checks=None, **overrides):
        """Start an effect on strip i with its defaults, except: every slider
        at `sliders` (a share of its range, 0 to 1), every option at `checks`,
        and `overrides` by argument name."""
        args = []
        known = {a["name"] for a in self.desc(fppd, name)}
        assert set(overrides) <= known, f"{name} has no {set(overrides) - known}, only {known}"
        for a in self.desc(fppd, name):
            v = a.get("default", "")
            if a["type"] == "range" and a["name"].lower() != "brightness" and sliders is not None:
                v = str(round(int(a["min"]) + sliders * (int(a["max"]) - int(a["min"]))))
            elif a["type"] == "bool" and checks is not None:
                v = "1" if checks else "0"
            args.append(str(overrides.get(a["name"], v)))
        fppd.command("Overlay Model Effect", f"S{i}", "Enabled", name, *args)

    def stop(self, fppd, i):
        fppd.command("Overlay Model Effect", f"S{i}", "Enabled", "Stop Effects")


def wled_effects(fppd):
    names = [n for n in fppd.get("/overlays/effects") if n.startswith("WLED")]
    assert len(names) > 100, len(names)
    return names


def pixels(data):
    return [tuple(data[k:k + 3]) for k in range(0, len(data), 3)]


def lit(data):
    return any(data)


def frames(rx, seconds):
    """The frames of the next `seconds`."""
    since = time.monotonic()
    time.sleep(seconds)
    return [f for _, f in rx.snapshot(since)]
