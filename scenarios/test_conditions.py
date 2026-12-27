"""The If command's Check and the expressions behind it and Set Variable:
condition groups, numeric and text comparisons, formulas in Name and Value,
the Sun and GPIO sources, sequential and parallel command lists, the
editor's preview and validation routes, and tinyexpr's operators and
functions."""

import http.server
import itertools
import datetime
import json
import math
import threading
import time
import urllib.parse

import pytest


def set_variable(name, value):
    return {"command": "Set Variable", "args": [name, "Value", str(value), "1", "0", "100", ""]}


def variable(fppd, name):
    """One variable's value, "" if it isn't set."""
    return str(fppd.get("/variables/" + urllib.parse.quote(name), timeout=5))


def leaf(name, comparator, value, source="Expression", negate=False):
    return {"source": source, "name": name, "comparator": comparator, "value": value, "not": negate}


def group(op, *conditions, negate=False):
    return {"op": op, "not": negate, "conditions": list(conditions)}


TRUE = leaf("1", "equal to", "1")
FALSE = leaf("1", "equal to", "2")

_names = itertools.count()


def check(fppd, cond):
    """Runs an If with cond as its Check: "yes" if it ran Then, "no" if it
    ran Otherwise."""
    name = f"If{next(_names)}"
    fppd.post("/command", {"command": "If", "args": [
        json.dumps(cond), json.dumps([set_variable(name, "yes")]), "Sequential",
        json.dumps([set_variable(name, "no")]), "Sequential"]})
    return fppd.wait_for(lambda: variable(fppd, name), timeout=5, what=f"the If on {cond}")


def set_vars(fppd, **kv):
    for k, v in kv.items():
        fppd.command("Set Variable", k, "Value", v, "1", "0", "100", "")


def evaluate(fppd, expression):
    """Set Variable's Expression mode: what fppd computes for expression."""
    name = f"Expr{next(_names)}"
    fppd.post("/command", {"command": "Set Variable",
                           "args": [name, "Expression", "", "1", "0", "100", expression]})
    return variable(fppd, name)


GROUPS = [
    (group("AND", TRUE, TRUE), "yes"),
    (group("AND", TRUE, FALSE), "no"),
    (group("AND", FALSE, TRUE), "no"),
    (group("OR", FALSE, TRUE), "yes"),
    (group("OR", FALSE, FALSE), "no"),
    (group("AND", TRUE, TRUE, negate=True), "no"),
    (group("OR", FALSE, FALSE, negate=True), "yes"),
    # A NOT leaf inside a group, and a group inside a group.
    (group("AND", TRUE, leaf("1", "equal to", "2", negate=True)), "yes"),
    (group("OR", FALSE, group("AND", TRUE, TRUE)), "yes"),
    (group("AND", TRUE, group("OR", FALSE, FALSE)), "no"),
    # Nothing to check: AND of nothing holds, OR of nothing doesn't.
    (group("AND"), "yes"),
    (group("OR"), "no"),
    # An op other than OR is AND.
    (group("XOR", TRUE, FALSE), "no"),
    # A child that is neither a group nor a leaf is dropped, not counted.
    (group("AND", {"bogus": 1}, TRUE), "yes"),
    (group("OR", {"bogus": 1}, FALSE), "no"),
]


def test_groups_combine_their_conditions(fppd):
    """An If's Check with several conditions: ALL (AND) or ANY (OR) of
    them, NOT on a group or a leaf, groups nested in groups, and a child
    that can't be read dropped rather than taken as true or false.
    The If command itself is d7b5ecb51."""
    fppd.start()
    wrong = {}
    for i, (cond, want) in enumerate(GROUPS):
        got = check(fppd, cond)
        if got != want:
            wrong[i] = (json.dumps(cond), got, want)
    assert not wrong, f"wrong answers (index: check, got, wanted): {wrong}"


COMPARISONS = [
    # Numbers compare as numbers: "10" sorts before "9" as text.
    ("Count", "greater than", "9", "yes"),
    ("Count", "less than", "9", "no"),
    ("Count", "greater or equal", "10", "yes"),
    ("Count", "less or equal", "10.0", "yes"),
    ("Count", "equal to", "10.0", "no"),  # equal to is always text
    ("Count", "not equal to", "11", "yes"),
    ("Count", "between", "5,20", "yes"),
    ("Count", "between", "20,5", "yes"),  # a reversed numeric range is the same range
    ("Count", "between", "11,20", "no"),
    ("Count", "between", "5", "no"),  # no comma
    ("Count", "between", "5,x", "no"),  # a bound that isn't a number
    # Only a whole number is a number: "10abc" is text, so it compares as text.
    ("Mixed", "greater than", "9", "no"),
    ("Mixed", "less than", "9", "yes"),
    ("Word", "contains", "ell", "yes"),
    ("Word", "contains", "xyz", "no"),
    ("Word", "greater than", "abc", "yes"),
    ("Word", "less or equal", "abc", "no"),
    ("Word", "no such comparator", "hello", "no"),
    # A name that is no variable is the text itself.
    ("Unset", "equal to", "Unset", "yes"),
]


def test_comparators(fppd):
    """Every comparator, on numbers, text that starts with digits, and words."""
    fppd.start()
    set_vars(fppd, Count="10", Mixed="10abc", Word="hello")
    wrong = {}
    for name, cmp_, value, want in COMPARISONS:
        got = check(fppd, leaf(name, cmp_, value))
        if got != want:
            wrong[(name, cmp_, value)] = got
    assert not wrong, f"wrong answers: {wrong}"


FORMULAS = [
    # Value is computed when it looks like a formula, with no "=" needed.
    ("Count", "equal to", "count*2", "yes"),
    ("Count", "equal to", "=count*2", "yes"),
    ("Count", "equal to", "%%Count%%", "yes"),
    ("Count", "equal to", "1==count-5==", "yes"),  # "1" then "0"
    # Name too: a bare formula on the left.
    ("count+1", "equal to", "6", "yes"),
    # Names with '-' and '/' in them are names, not subtraction, whole or in
    # a formula.
    ("Score-Total", "equal to", "7", "yes"),
    ("Score-Total+1", "equal to", "8", "yes"),
    ("Score-Total", "less than", "Score-Total+1", "yes"),
    ("a/b", "equal to", "3", "yes"),
    # Plain text that is no variable stays text.
    ("Word", "equal to", "ON", "yes"),
    ("Word", "equal to", "OFF", "no"),
    # Value can be another variable.
    ("Count", "greater than", "count", "yes"),
    ("count", "equal to", "Five", "yes"),
    # Words joined by '-' or '/' that don't compile are the text.
    ("Show", "equal to", "on-air", "yes"),
    ("Rating", "equal to", "5-star-review", "yes"),
    # A formula that doesn't compile (nosuch is no variable) is not found, on
    # either side, rather than "" (which "10" is greater than) or its text
    # (which "10" is less than): with "=", bare, as a template, or next to a
    # real variable.
    ("Count", "greater than", "=nosuch-1", "no"),
    ("=nosuch+1", "equal to", "", "no"),
    ("Count", "greater than", "nosuch-1", "no"),
    ("Count", "less than", "nosuch-1", "no"),
    ("Count", "less than", "Count-x", "no"),
    ("Count", "greater than", "%%nosuch%%", "no"),
]


def test_formulas_and_variables_in_name_and_value(fppd):
    """Check's Name and Value read a variable when they name one exactly,
    compute a formula when they look like one ("=" or "%%name%%" optional),
    and are plain text otherwise; variable names with '-' and '/' in them
    stay names, also inside a formula. Words joined by '-' or '/' that don't
    compile are plain text; any other formula that doesn't compile reads as
    not found: false, and true with NOT.

    Regression: 7d1e1729d. A formula that failed to compile evaluated to
    "", so "Count greater than =nosuch-1" held and "Show equal to on-air"
    didn't."""
    fppd.start()
    set_vars(fppd, Count="10", count="5", Five="5", Word="ON", Show="on-air",
             Rating="5-star-review", **{"Score-Total": "7", "a/b": "3"})
    wrong = {}
    for name, cmp_, value, want in FORMULAS:
        got = check(fppd, leaf(name, cmp_, value))
        if got != want:
            wrong[(name, cmp_, value)] = got
    for name, cmp_, value in (("Count", "greater than", "=nosuch-1"), ("=nosuch+1", "equal to", ""),
                              ("Count", "less than", "nosuch-1"), ("Count", "greater than", "%%nosuch%%")):
        got = check(fppd, leaf(name, cmp_, value, negate=True))
        if got != "yes":
            wrong[(name, cmp_, value, "NOT")] = got
    assert not wrong, f"wrong answers: {wrong}"


def test_status_sources(fppd):
    """Player Status, Is Playing, Current Playlist, a GPIO pin nothing has
    set (not found: false, true with NOT) and an unknown source.

    Covers 71b217e47, which added the Player Status, Is Playing and
    Current Playlist sources."""
    fppd.start()
    assert check(fppd, leaf("", "equal to", "idle", source="Player Status")) == "yes"
    assert check(fppd, leaf("", "equal to", "0", source="Is Playing")) == "yes"
    assert check(fppd, leaf("", "equal to", "", source="Current Playlist")) == "yes"
    assert check(fppd, leaf("P8-07", "equal to", "0", source="GPIO Pin")) == "no"
    assert check(fppd, leaf("P8-07", "equal to", "0", source="GPIO Pin", negate=True)) == "yes"
    assert check(fppd, leaf("x", "equal to", "", source="No Such Source")) == "no"


def preview(fppd, **params):
    return fppd.get("/fppd/condition/preview?" + urllib.parse.urlencode(params))


def almanac(lat, lon, day, utc_offset, rising):
    """Sunrise or sunset in minutes after local midnight, by the US Naval
    Observatory's almanac approximation -- a different algorithm from FPP's
    SunRise, so the two agree to a few minutes, not exactly."""
    sin, cos, rad, deg = math.sin, math.cos, math.radians, math.degrees
    t = day.timetuple().tm_yday + ((6 if rising else 18) - lon / 15) / 24
    m = 0.9856 * t - 3.289
    sun_lon = (m + 1.916 * sin(rad(m)) + 0.020 * sin(rad(2 * m)) + 282.634) % 360
    ra = deg(math.atan(0.91764 * math.tan(rad(sun_lon)))) % 360
    ra = (ra + (sun_lon // 90) * 90 - (ra // 90) * 90) / 15
    sin_dec = 0.39782 * sin(rad(sun_lon))
    cos_h = ((cos(rad(90.833)) - sin_dec * sin(rad(lat)))
             / (cos(math.asin(sin_dec)) * cos(rad(lat))))
    h = deg(math.acos(cos_h))
    h = (360 - h if rising else h) / 15
    hours = (h + ra - 0.06571 * t - 6.622 - lon / 15 + utc_offset) % 24
    return hours * 60


def minutes(hhmm):
    h, m = hhmm.split(":")
    return int(h) * 60 + int(m)


SUN = [
    # No Latitude/Longitude: FPP's own default, near Colorado Springs.
    ({}, (38.938524, -104.600945), "America/Denver", -6),
    ({"Latitude": "-33.8688", "Longitude": "151.2093"}, (-33.8688, 151.2093),
     "Australia/Sydney", 11),
]


@pytest.mark.parametrize("where, at, tz, utc_offset", SUN, ids=["default", "sydney"])
def test_sun_source_uses_the_location_and_time_zone(fppd, where, at, tz, utc_offset):
    """The Sun source is today's sunrise or sunset as HH:MM local time, for
    the Latitude and Longitude settings (or FPP's default place without
    them), and compares as a time of day."""
    fppd.settings(**where)
    fppd.start(fake_time="2026-10-17 12:00:00", tz=tz)
    times = {}
    for which in ("Sunrise", "Sunset"):
        r = preview(fppd, source="Sun", name=which)
        assert r["found"], r
        times[which] = r["value"]
        want = almanac(*at, datetime.date(2026, 10, 17), utc_offset, which == "Sunrise")
        assert abs(minutes(r["value"]) - want) <= 5, \
            f"{which} {r['value']}, the almanac says {int(want) // 60:02d}:{int(want) % 60:02d}"
    # 12:00 is between them, as times not text.
    assert check(fppd, leaf("Sunrise", "less than", "12:00", source="Sun")) == "yes"
    assert check(fppd, leaf("Sunset", "greater than", "12:00", source="Sun")) == "yes"
    assert check(fppd, leaf("", "between", f"{times['Sunrise']},{times['Sunset']}",
                            source="Time")) == "yes"


def test_condition_preview(fppd):
    """GET /api/fppd/condition/preview: one source's value, or with a
    comparator the whole leaf -- both sides and the result, as If would
    evaluate it.

    Covers fc4b419eb: the comparator (whole-leaf) mode, and a name that is a
    variable or a formula read as such rather than as text. Also covers
    4a232b973: the Value side and the result come back when the source does
    not resolve."""
    fppd.start()
    set_vars(fppd, Count="10")
    r = preview(fppd, source="Expression", name="Count")
    assert (r["found"], r["value"]) == (True, "10"), r
    r = preview(fppd, source="Expression", name="Count", comparator="greater than", value="Count-1")
    assert (r["found"], r["value"], r["rhsValue"], r["result"]) == (True, "10", "9", True), r
    r = preview(fppd, source="Expression", name="Count", comparator="greater than", value="9",
                **{"not": "true"})
    assert r["result"] is False, r
    # A source that doesn't resolve: no value, and the result is the NOT.
    assert preview(fppd, source="GPIO Pin", name="P9-12")["found"] is False
    r = preview(fppd, source="GPIO Pin", name="P9-12", comparator="equal to", value="1",
                **{"not": "true"})
    assert (r["found"], r["rhsValue"], r["result"]) == (False, "1", True), r
    # An "=" Value that fails to compile: the result is the NOT, as If has it.
    r = preview(fppd, source="Expression", name="Count", comparator="greater than", value="=nosuch-1")
    assert r["result"] is False, r
    r = preview(fppd, source="Expression", name="=nosuch+1")
    assert r["found"] is False, r


VALIDATE = [
    # The If editor's fields (conditionExpr=true).
    ("Count", True, True, "variable"),
    ("Count+1", True, True, "formula"),
    ("=sqrt(Count)", True, True, "formula"),
    ("Count+(", True, False, "formula"),
    ("ON", True, True, "literal"),
    ("on-air", True, True, "literal"),
    ("nosuch-1", True, False, "formula"),
    # Set Variable's Expression field.
    ("=1+2", False, True, "formula"),
    ("=1+", False, False, "formula"),
    ("a %%Count%% b", False, True, "template"),
    ("a %%Nope%% b", False, False, "template"),
    ("Count", False, True, "literal"),
]


def test_validate_expression(fppd):
    """GET /api/variables?validateExpression= says whether a field compiles
    and how it will be read: a variable, a formula, a template or plain
    text.

    Covers 4a232b973: conditionExpr=true classifies the If editor's fields
    the way If reads them, where a bare compile called every name valid.
    And 986fa2943: Set Variable's Expression field (no conditionExpr) is
    classified too -- formula, template or literal -- so the editor can warn
    that a bare variable name is stored as text; before it, those answers
    carried no kind.  (The editor's warning is web/tests/command-editor.spec.ts.)"""
    fppd.start()
    set_vars(fppd, Count="10")
    wrong = {}
    for text, cond, valid, kind in VALIDATE:
        q = {"validateExpression": text} | ({"conditionExpr": "true"} if cond else {})
        r = fppd.get("/variables?" + urllib.parse.urlencode(q))
        if (r.get("valid"), r.get("kind")) != (valid, kind):
            wrong[(text, cond)] = r
    assert not wrong, f"wrong answers: {wrong}"


class SlowServer:
    """An HTTP server that answers every request after `delay` seconds."""

    def __init__(self, delay):
        self.hits = []
        hits = self.hits

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                time.sleep(delay)
                hits.append(time.monotonic())
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/hook"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.mark.parametrize("mode", ["Sequential", "Parallel"])
def test_sequential_commands_wait_for_the_one_before(fppd, mode):
    """Then Run with a slow URL command first: Sequential starts the next
    command only once the URL has answered, Parallel at once, and neither
    holds up the caller."""
    server = SlowServer(2.0)
    try:
        fppd.start()
        cmds = [{"command": "URL", "args": [server.url, "GET", ""]},
                set_variable("After", "1"), set_variable("Last", "1")]
        began = time.monotonic()
        fppd.post("/command", {"command": "If", "args": [
            json.dumps(TRUE), json.dumps(cmds), mode, "", "Sequential"]})
        assert time.monotonic() - began < 1.0, "the If waited for its commands"
        fppd.wait_for(lambda: variable(fppd, "Last") == "1", timeout=10,
                      what="the last command in the list")
        done = time.monotonic()
        if mode == "Sequential":
            assert server.hits, "the next command ran before the URL answered"
            assert server.hits[0] <= done
        else:
            assert not server.hits, "Parallel waited for the URL"
        assert variable(fppd, "After") == "1"
        fppd.wait_for(lambda: server.hits, timeout=10, what="the URL to be fetched")
    finally:
        server.close()


EXPRESSIONS = [
    ("=10-4", "6"),
    ("=7/2", "3.5"),
    ("=-3+1", "-2"),
    ("=2^10", "1024"),
    ("=7%3", "1"),
    ("=(1,2)", "2"),
    ("=2*(3+4)", "14"),
    ("=abs -3", "3"),
    ("=floor(2.7)+ceil(2.2)", "5"),
    ("=sqrt(16)", "4"),
    ("=pow(2,3)", "8"),
    ("=log10(1000)", "3"),
    ("=log(100)", "2"),
    ("=ln(e)", "1"),
    ("=exp(0)", "1"),
    ("=pi", "3.141593"),
    ("=atan2(1,1)*4", "3.141593"),
    ("=sin(0)+cos(0)+tan(0)", "1"),
    ("=asin(1)*2", "3.141593"),
    ("=acos(1)+atan(0)", "0"),
    ("=sinh(0)+cosh(0)+tanh(0)", "1"),
    ("=fac(5)", "120"),
    ("=fac(0)", "1"),
    ("=ncr(5,2)", "10"),
    ("=npr(5,2)", "20"),
    ("=rgb(1,2,3)", "66051"),
    ("=rgb(255,255,255)", "16777215"),
    ("=hsv(0,0,1)", "16777215"),  # no saturation: grey
    ("=hsv(0,1,1)", "16711680"),  # red
    ("=hsv(1/6,1,1)", "16776960"),  # yellow
    ("=hsv(1/3,1,1)", "65280"),  # green
    ("=hsv(1/2,1,1)", "65535"),  # cyan
    ("=hsv(2/3,1,1)", "255"),  # blue
    ("=hsv(5/6,1,1)", "16711935"),  # magenta
    ("=hsv(0,1,0.5)", "8323072"),  # dark red
    # The hue wraps round the wheel (regression: f44650e15, where 1.0 and
    # past it came out magenta).
    ("=hsv(1,1,1)", "16711680"),  # red again
    ("=hsv(1.5,1,1)", "65535"),  # cyan, as 0.5
    ("=hsv(-0.25,1,1)", "8323327"),  # violet, as 0.75
    # A hue that isn't a number is red (f44650e15: it was cast from NaN to
    # int, which is undefined; arm64 happens to give red, x86 does not).
    ("=hsv(1/0,1,1)", "16711680"),
    ("=hsv(0/0,1,1)", "16711680"),
    ("=if(1,5,6)", "5"),
    ("=if(0,5,6)", "6"),
    ("=if(count-5,5,6)", "6"),
    ("=count*2", "10"),
    ("=1/0", "inf"),
    ("=1e30", "1000000000000000019884624838656"),
    # Templates: text with ==math== and %%variable%% in it.
    ("a==1+1==b", "a2b"),
    ("x%%Word%%y", "xONy"),
    ("==count==/==count*2==", "5/10"),
    ("plain", "plain"),
]


def test_expression_operators_and_functions(fppd):
    """Set Variable's Expression mode: every tinyexpr operator, its built-in
    functions and FPP's own rgb(), hsv() and if(), variables, and the
    ==math== and %%variable%% templates."""
    fppd.start()
    set_vars(fppd, count="5", Word="ON")
    wrong = {}
    for expr, want in EXPRESSIONS:
        got = evaluate(fppd, expr)
        if got != want:
            wrong[expr] = (got, want)
    assert not wrong, f"wrong values (got, wanted): {wrong}"


@pytest.mark.parametrize("expr", ["=1+", "=nosuchfunc(1)", "=2 $ 3", "a %%Nope%% b"])
def test_an_expression_that_does_not_compile_sets_nothing(fppd, expr):
    """A Set Variable expression that doesn't compile is refused and leaves
    the variable as it was."""
    fppd.start()
    set_vars(fppd, Target="before")
    try:
        fppd.post("/command", {"command": "Set Variable",
                               "args": ["Target", "Expression", "", "1", "0", "100", expr]})
    except Exception as e:  # noqa: BLE001 -- refused is right
        print(f"{expr!r} answered: {e}")
    assert variable(fppd, "Target") == "before"


@pytest.mark.parametrize("start, amount, times, want", [
    ("999996", "1", 3, "999999"),  # the control: six digits
    ("999999", "1", 3, "1000002"),
    ("1234567", "1", 1, "1234568"),
    ("-999999", "-1", 2, "-1000001"),
    ("12345.67", "0.01", 1, "12345.68"),
    ("0.1", "0.2", 5, "1.1"),
], ids=["six_digits", "past_a_million", "seven_digits", "counting_down", "cents", "no_rounding_error"])
def test_increment_keeps_every_digit(fppd, start, amount, times, want):
    """Set Variable's Increment stores the sum with all its digits, and
    answers with the same number.

    Regression: b97a6e092b (FalconChristmas/fpp#3330). The sum was written
    with six digits: 999999 + 1 became "1e+06", which 1 more never changed,
    and 12345.67 + 0.01 became 12345.7."""
    fppd.start()
    set_vars(fppd, Total=start)
    seen = []
    for _ in range(times):
        answer = fppd.command("Set Variable", "Total", "Increment", "", amount, "0", "100", "")
        # The stored text: GET /variables/Total comes back as a JSON number.
        seen.append(fppd.get("/variables")["Total"]["value"])
        assert float(answer) == float(seen[-1])
    assert seen[-1] == want, f"{start} + {amount}, {times} times: {seen}"


@pytest.mark.parametrize("start, amounts, want", [
    ("20.3", ["0.4"], "20.7"),  # the control
    ("20.3", ["-20"], "0.3"),
    ("100.1", ["-100", "-0.1"], "0"),
    ("0.1", ["-0.3", "0.2"], "0"),
    ("-20.3", ["20"], "-0.3"),
    ("0.001", ["0.002"], "0.003"),
    ("100.1", ["-100"], "0.1"),
    ("1766800000.123456", ["-1766800000"], "0.123456"),
    ("667e19", ["-617e19"], "5e+20"),
], ids=["no_noise", "larger_part_gone", "down_to_zero", "through_zero", "below_zero", "small_numbers",
        "one_digit_left", "sixteen_digits", "past_1e19"])
def test_increment_stores_no_rounding_noise(fppd, start, amounts, want):
    """A sum has the decimals of the numbers in it, so that a Check for it is
    true: 20.3 - 20 is 0.3, and back at nothing it is 0.

    Regression: 23355d044b (FalconChristmas/fpp#3330). With 15 digits stored,
    20.3 - 20 was 0.300000000000001, and "equal to" compares text.
    Regression, the last two: 37383c11f3. The first fix kept 15 digits of the larger
    number, and seconds with microseconds have 16."""
    fppd.start()
    set_vars(fppd, Total=start)
    for amount in amounts:
        answer = fppd.command("Set Variable", "Total", "Increment", "", amount, "0", "100", "")
    assert (float(answer), fppd.get("/variables")["Total"]["value"]) == (float(want), want)
    if "e" not in want:  # 5e+20 typed as a Value is math
        assert check(fppd, leaf("Total", "equal to", want)) == "yes"


LIMITS = [
    ("3", "1,5", "yes"),  # the controls: no sign and no formula
    ("9", "1,5", "no"),
    ("-30", "-10,5", "no"),
    ("-3", "-10,5", "yes"),
    ("3", "-10,5", "yes"),
    ("-3", "-1, -10", "yes"),  # a reversed range, with a space
    ("-0.5", "-1.5,0", "yes"),
    ("10", "5,8*2", "yes"),
    ("10", "Low,Low*3", "yes"),
    ("2", "pow(2,3),9", "no"),  # the comma in the brackets belongs to pow
    ("8", "pow(2,3),9", "yes"),
    ("3", "Both", "yes"),  # one variable with both limits in it
    ("9", "Both", "no"),
    ("3", "-10,nosuch-1", "no"),  # a limit that doesn't compile
]


def test_between_takes_each_limit_by_itself(fppd):
    """"between" with a limit below zero, as for an outside temperature, or
    with a formula as a limit, in the If and in the editor's preview.

    Regression: a3ba9d5d43 (FalconChristmas/fpp#3331). "-10,5" was evaluated
    as one formula, which gives its last number, so "between" was left with
    one limit and was false for every value."""
    fppd.start()
    set_vars(fppd, Low="4", Both="1,5")
    wrong = {}
    for temp, limits, want in LIMITS:
        set_vars(fppd, Temp=temp)
        got = check(fppd, leaf("Temp", "between", limits))
        shown = preview(fppd, source="Expression", name="Temp", comparator="between", value=limits)["result"]
        if (got, shown) != (want, want == "yes"):
            wrong[(temp, limits)] = got, shown
    assert not wrong, f"wrong answers, as (If, preview): {wrong}"


@pytest.mark.parametrize("temp, limits, want", [
    ("4", "=Low-1,=Low+1", "yes"),  # the control: no space
    ("4", "=Low-1, =Low+1", "yes"),
    ("9", "=Low-1, =Low+1", "no"),
    ("7", "5 ,10", "yes"),
    ("7", " 5 , 10 ", "yes"),
    ("7", "%%yard,temp%%,20", "yes"),
    ("3", "%%yard,temp%%,20", "no"),
    ("7", "Low,\nHigh", "yes"),
])
def test_between_with_spaces_and_a_comma_in_a_name(fppd, temp, limits, want):
    """Spaces around the limits of a "between" don't count, and the comma in
    a wrapped variable name isn't the one between the limits.

    Regression: b1a400bf99 (FalconChristmas/fpp#3331). The space stayed with
    its limit: "= =Low+1" does not compile, and "5 " is no number. Regression, the line
    break the If editor's Value field can hold: b66c630d39."""
    fppd.start()
    set_vars(fppd, Low="4", High="10", Temp=temp, **{"yard,temp": "5"})
    shown = preview(fppd, source="Expression", name="Temp", comparator="between", value=limits)
    assert (check(fppd, leaf("Temp", "between", limits)), shown["result"]) == (want, want == "yes"), shown


def kind(fppd, text, comparator):
    got = fppd.get("/variables?" + urllib.parse.urlencode(
        {"validateExpression": text, "conditionExpr": "true", "comparator": comparator}))
    return got["kind"], got["valid"]


def test_the_editor_is_told_about_each_limit(fppd):
    """What the If editor's badge says about a Value: with "between" each
    limit is checked by itself, as the If evaluates it.

    Regression: 8eebf9d971 (FalconChristmas/fpp#3331). The whole Value was
    checked, so a formula in both limits was called invalid."""
    fppd.start()
    set_vars(fppd, Low="4")
    assert kind(fppd, "Low", "equal to") == ("variable", True)
    assert kind(fppd, "1,5", "between") == ("literal", True)
    got = {limits: kind(fppd, limits, "between") for limits in ("=Low-1,=Low+1", "Low,100", "-10,nosuch-1")}
    assert got == {"=Low-1,=Low+1": ("formula", True), "Low,100": ("variable", True),
                   "-10,nosuch-1": ("formula", False)}


def test_the_editor_is_told_about_a_limit_that_is_only_text(fppd):
    """A mistyped variable name as a limit makes the Check false, so the
    badge says text, whatever the other limit is. A time, a day, a month and
    a date are limits.

    Regression: b66c630d39 (FalconChristmas/fpp#3331). The badge showed the kind of
    the other limit: "Variable" for "Low,Lwo"."""
    fppd.start()
    set_vars(fppd, Low="4")
    got = {limits: kind(fppd, limits, "between")[0] for limits in ("Low,Lwo", "Lwo,Low", "=Low+1,Lwo")}
    assert set(got.values()) == {"literal"}, got
    got = {limits: kind(fppd, limits, "between")[0] for limits in (
        "Low,20", "Low,18:15", "Low,Friday", "Low,December", "Low,2026-12-24")}
    assert set(got.values()) == {"variable"}, got


DATES = [
    ("equal to", "2026-12-24", "yes"), ("equal to", "2026-12-25", "no"),
    ("less than", "2026-12-26", "yes"), ("greater than", "2026-12-26", "no"),
    ("greater than", "2026-12-01", "yes"), ("less than", "2026-12-01", "no"),
]
DATE_RANGES = [
    ("2026-12-01,2026-12-24", "yes"), ("2026-12-24, 2027-01-06", "yes"), ("2026-12-31,2026-12-01", "yes"),
    ("2026-12-01,2026-12-23", "no"), ("2026-12-01,LastDay", "yes"),
]


def test_a_check_on_the_date(fppd):
    """fpp_current_date (YYYY-MM-DD) compared with a date typed as Value, and
    with a range of them. The same dates without dashes are the control.
    Typed after "=", a date is still the formula it looks like.

    Regression: 82661fda31 (FalconChristmas/fpp#3332). The dashes made the
    typed date a formula, so the date was compared with "1990"."""
    fppd.start(fake_time="2026-12-24 12:00:00", tz="America/Denver")
    assert variable(fppd, "fpp_current_date") == "2026-12-24"
    # A variable whose name is in the date must not make it a formula again.
    set_vars(fppd, Compact="20261224", LastDay="2026-12-31", **{"12": "x"})
    for c, d, want in DATES:
        assert check(fppd, leaf("Compact", c, d.replace("-", ""))) == want, f"the control: {c} {d}"
    wrong = {}
    for c, d, want in DATES + [("between", r, w) for r, w in DATE_RANGES]:
        got = check(fppd, leaf("fpp_current_date", c, d))
        if got != want:
            wrong[(c, d)] = got
    assert not wrong, f"on 2026-12-24, wrong answers: {wrong}"
    kinds = {text: fppd.get("/variables?" + urllib.parse.urlencode(
        {"validateExpression": text, "conditionExpr": "true"}))["kind"]
        for text in ("2026-12-24", "2026-12-01,2026-12-31", "=2026-12-24", "2026-1", "12026-12-24")}
    assert kinds == {"2026-12-24": "literal", "2026-12-01,2026-12-31": "literal",
                     "=2026-12-24": "formula", "2026-1": "formula", "12026-12-24": "formula"}
    assert evaluate(fppd, "=2026-12-24") == "1990"


def test_a_subtraction_that_is_no_date_is_calculated(fppd):
    """3600-60-10 has the digits of a date, but no month 60: it is 3530.

    Regression: b810b1a349 (FalconChristmas/fpp#3332). Every number written
    that way was a date, and so text."""
    fppd.start()
    set_vars(fppd, Left="3530")
    assert check(fppd, leaf("Left", "equal to", "3600-60-10")) == "yes"
    assert check(fppd, leaf("Left", "equal to", "3600-10-32")) == "no"
    assert preview(fppd, source="Expression", name="Left", comparator="equal to",
                   value="3600-10-32")["rhsValue"] == "3558"
