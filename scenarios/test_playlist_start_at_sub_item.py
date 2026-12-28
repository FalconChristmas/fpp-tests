"""Start Playlist At Item with its last argument, the entry of the item: a
sub-playlist is one item of the playlist file, but fppd plays its entries one
by one, and the status page lists them so. Play on a row of that list starts
the entry in it.

fppd's /fppd/playlist/config has both numbers for every entry it has loaded.
"""

import pytest

from test_playlist_commands import status_name, wait_idle, wait_trace
from test_playlist_entries import pause, playlist, status, step, trace


def sub(name):
    return {"type": "playlist", "enabled": 1, "playOnce": 0, "name": name}


def plain(name, main=(), lead_in=(), lead_out=(), **extra):
    """playlist() without the reset in its lead-in."""
    return playlist(name, main=main, lead_out=lead_out, **extra) | {"leadIn": list(lead_in)}


def start_at(fppd, name, item, *sub_item, repeat="false"):
    fppd.command("Start Playlist At Item", name, str(item), repeat, "false", "false", *map(str, sub_item))


def stop(fppd):
    fppd.command("Stop Now")
    wait_idle(fppd)


def entries(fppd):
    c = fppd.get("/fppd/playlist/config")
    return [e for s in ("leadIn", "mainPlaylist", "leadOut") for e in c.get(s, [])]


@pytest.mark.parametrize("playing", [False, True], ids=["stopped", "playing"])
def test_start_at_any_entry_of_a_playlist_with_sub_playlists(fppd, playing):
    """Every entry can be started by its two numbers, in the lead-in, the main
    section and the lead-out, with sub-playlists inside each other, twice in
    one playlist, empty, missing, and with an entry that doesn't load.

    Regression: 7fb2a8247f. The entry's number was not there: the item always
    started at its first entry, so nothing could start the others.
    """
    fppd.write("playlists/Inner.json", plain("Inner", [pause(32)], [pause(31)], [pause(33)]))
    fppd.write("playlists/Middle.json", plain("Middle", [pause(21), sub("Inner"), {"type": "nonsense"}, pause(22)]))
    fppd.write("playlists/Empty.json", plain("Empty"))
    fppd.write("playlists/P.json", plain(
        "P", lead_in=[pause(1001), sub("Inner")],
        main=[sub("Empty"), pause(1004), sub("Middle"), sub("Missing"), sub("Middle"), pause(1008)],
        lead_out=[sub("Inner"), sub("Empty")]))
    inner = [(1, 31), (2, 32), (3, 33)]
    middle = [(1, 21), (2, 31), (3, 32), (4, 33), (6, 22)]  # 5 doesn't load
    want = [(1, 1, 1001)] + [(2, *e) for e in inner] + [(4, 1, 1004)] + [(5, *e) for e in middle] \
        + [(7, *e) for e in middle] + [(8, 1, 1008)] + [(9, *e) for e in inner]
    fppd.start()

    def plays(item, *sub_item):
        """The place of the entry that plays after the command, from 0."""
        if not playing:
            stop(fppd)
        start_at(fppd, "P", item, *sub_item)
        fppd.wait_for(lambda: status_name(fppd) == "playing", timeout=5, interval=0.05, what="P to play")
        return int(status(fppd)["current_playlist"]["index"]) - 1

    assert plays(1) == 0
    first = {}
    for n, w in enumerate(want):
        first.setdefault(w[0], n)
    # As before without the number, or with 0: the item's first entry. An item
    # with no entry starts the next one that has.
    items = {i: first.get(i, first.get(i + 1, 0)) for i in range(1, 11)}
    assert {i: plays(i) for i in items} == items
    assert {i: plays(i, 0) for i in items} == items

    got = [plays(item, n) for item, n, _ in want]
    assert got == list(range(len(want))), "the place of each entry, and of the one that played"
    assert [(e["item"], e["subItem"], e["duration"]) for e in entries(fppd)] == want
    # Not loaded, and past the item's last one: the next that is there.
    assert plays(5, 5) == want.index((5, 6, 22))
    assert plays(2, 9) == want.index((4, 1, 1004))
    assert plays(9, 9) == 0, "past the end is the top, as for an item past the end"


def test_the_rest_follows_an_entry_of_a_sub_playlist(fppd):
    """Started at an entry of a sub-playlist, the rest of that plays, then the
    rest of the playlist. The same from a command entry of another playlist,
    which starts it only once that entry has run.

    Regression: 7fb2a8247f. The sub-playlist played from its first entry."""
    fppd.write("playlists/S.json", plain("S", [step(2), step(3), step(4)]))
    fppd.write("playlists/P.json", plain("P", [step(1), sub("S"), step(5)], lead_out=[step(6)]))
    fppd.write("playlists/Q.json", playlist("Q", [
        {"type": "command", "enabled": 1, "playOnce": 0, "command": "Start Playlist At Item",
         "args": ["P", "2", "false", "false", "false", "3"]}, pause(30)]))
    fppd.start()
    fppd.command("Set Variable", "trace", "Value", "0")
    start_at(fppd, "P", 2, 2)
    wait_trace(fppd, "3456")
    wait_idle(fppd)
    fppd.command("Start Playlist", "Q", "false", "false")
    wait_trace(fppd, "456")
    wait_idle(fppd)


@pytest.mark.parametrize("random", [1, 2], ids=["once", "every-loop"])
@pytest.mark.parametrize("item, sub_item, first", [(1, 1, "1"), (2, 3, "4"), (3, 1, "5")],
                         ids=["item-1", "sub-playlist", "after-it"])
def test_start_at_an_entry_of_a_random_playlist(fppd, random, item, sub_item, first):
    """In a shuffled playlist the entry asked for plays first, then all the
    others: item 1 too, which without the entry's number is a normal start,
    with a random one first.

    Regression: 7fb2a8247f. Item 1 started a random entry, and an entry of a
    sub-playlist could not be asked for."""
    fppd.write("playlists/S.json", plain("S", [step(2), step(3), step(4)]))
    fppd.write("playlists/P.json", plain("P", [step(1), sub("S"), step(5), step(6)], random=random))
    fppd.start()

    def run(*numbers):
        fppd.command("Set Variable", "trace", "Value", "0")
        start_at(fppd, "P", *numbers)
        wait_idle(fppd)
        t = trace(fppd)
        assert sorted(t) == list("123456"), t
        return t[0]

    # Repeated, so that a shuffle can't put it first by chance each time.
    assert [run(item, sub_item) for _ in range(6)] == [first] * 6
    if item == 1:
        assert {run(1) for _ in range(12)} != {"1"}, "item 1 alone is no longer a random start"


def test_start_at_an_entry_of_the_playing_random_playlist(fppd):
    """The numbers of the entries of a playing playlist are those of the file,
    in whatever order it was shuffled: each starts its own entry.

    Regression: 7fb2a8247f. /fppd/playlist/config said nothing about where in the
    file an entry was, and its place in the list started another one."""
    fppd.write("playlists/S.json", plain("S", [pause(302), pause(303), pause(304)]))
    fppd.write("playlists/P.json", plain("P", [pause(301), sub("S"), pause(305), pause(306)], random=1))
    fppd.start()
    start_at(fppd, "P", 1)
    fppd.wait_for(lambda: status_name(fppd) == "playing", what="P to play")
    numbers = {301: (1, 1), 302: (2, 1), 303: (2, 2), 304: (2, 3), 305: (3, 1), 306: (4, 1)}
    for _ in range(3):
        for want in [e["duration"] for e in entries(fppd)]:
            now = {e["duration"]: (e.get("item"), e.get("subItem")) for e in entries(fppd)}
            assert now == numbers
            start_at(fppd, "P", *now[want])  # shuffles the others again
            cur = int(status(fppd)["current_playlist"]["index"])
            assert entries(fppd)[cur - 1]["duration"] == want


def test_a_sub_playlist_edited_while_the_playlist_plays(fppd):
    """fppd plays on with the sub-playlist as it was, and the status page can
    have the numbers of the new file. They still start the items outside that
    sub-playlist; its own new entries, which fppd doesn't have, start the item
    after it.

    Regression: 7fb2a8247f. The numbers of T's second entry started its first."""
    fppd.write("playlists/S.json", plain("S", [pause(302), pause(303)]))
    fppd.write("playlists/T.json", plain("T", [pause(305), pause(306)]))
    fppd.write("playlists/P.json", plain("P", [pause(301), sub("S"), pause(304), sub("T")]))
    fppd.start()
    start_at(fppd, "P", 1)
    fppd.wait_for(lambda: status_name(fppd) == "playing", what="P to play")
    fppd.write("playlists/S.json", plain("S", [pause(311), pause(302), pause(303), pause(312)]))

    def plays(*numbers):
        start_at(fppd, "P", *numbers)
        return entries(fppd)[int(status(fppd)["current_playlist"]["index"]) - 1]["duration"]

    got = {n: plays(*n) for n in [(1, 1), (3, 1), (4, 1), (4, 2), (2, 1), (2, 2), (2, 3), (2, 4)]}
    assert got == {(1, 1): 301, (3, 1): 304, (4, 1): 305, (4, 2): 306,
                   (2, 1): 302, (2, 2): 303, (2, 3): 304, (2, 4): 304}


def test_the_numbers_of_an_inserted_item(fppd):
    """Of an insert of one item only that item is loaded; its number is still
    the one in the playlist file, so it can be started again by it.

    Regression: 7fb2a8247f. There was no number, and its place in the list (1)
    started the playlist's first item."""
    fppd.write("playlists/S.json", plain("S", [pause(32), pause(33)]))
    fppd.write("playlists/P.json", plain("P", [pause(300)]))
    fppd.write("playlists/Q.json", plain("Q", [pause(31), sub("S"), pause(34)], lead_in=[pause(30)]))
    fppd.start()
    fppd.command("Start Playlist", "P", "false", "false")
    fppd.wait_for(lambda: status_name(fppd) == "playing", what="P to play")

    def current(name):
        return fppd.wait_for(lambda: (c := status(fppd).get("current_playlist", {})).get("playlist") == name and c,
                             timeout=10, interval=0.1, what=f"{name} to play")

    fppd.command("Insert Playlist Immediate", "Q", "4", "4", "false")
    current("Q")
    assert [(e["item"], e["subItem"], e["duration"]) for e in entries(fppd)] == [(4, 1, 34)]
    start_at(fppd, "Q", 4, 1)
    fppd.wait_for(lambda: len(entries(fppd)) == 5, timeout=10, interval=0.1, what="all of Q")
    assert current("Q")["index"] == "5"
    stop(fppd)
