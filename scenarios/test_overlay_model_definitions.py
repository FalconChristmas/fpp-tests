"""Pixel overlay model definitions as other programs write them: xLights'
sparse custom models, files edited by hand, damaged ones, and the old Channel
Memory Maps file."""

import os

from ddp import DdpReceiver
from test_overlays import fill, matrix, put, raw_data, setup, wait_output


def custom(name, cells, channels, start=1, cpn=3, **extra):
    """A custom model in xLights' sparse form, "node,row,col[,layer];..."."""
    return dict({"Name": name, "Type": "Channel", "StartChannel": start, "ChannelCount": channels,
                 "ChannelCountPerNode": cpn, "Orientation": "custom", "StartCorner": "TL",
                 "StringCount": 1, "StrandsPerString": 1, "compressedData": cells}, **extra)


def names(fppd):
    return [m["Name"] for m in fppd.get("/overlays/models")]


def test_a_sparse_custom_model_lights_each_node_at_its_place(fppd):
    """A custom prop with gaps, two layers and nodes numbered in no order: a
    picture put on it lights each node with the colour at the node's row and
    column (the second layer below the first), and what falls in a gap goes
    nowhere. Entries that place no node (cut short, node 0, off the grid)
    are left out alone."""
    cells = {2: (0, 0), 1: (0, 3), 3: (1, 1), 5: (2, 0), 4: (3, 3)}  # node: (row, column) in the picture
    setup(fppd, [custom("Star", "2,0,0;1,0,3;3,1,1;5,0,0,1;4,1,3,1;"
                        "7,2;;0,1,2;6,-1,0;6,0,99999;6,0,0,-2;word,0,2", 7 * 3)])
    with DdpReceiver(150) as rx:
        fppd.start()
        model = fppd.get("/overlays/model/Star")
        assert (model["width"], model["height"]) == (4, 4), model
        put(fppd, "model/Star/state", {"State": 1})
        picture = [[(10 * r + c + 1, 100 + 10 * r + c, 200 + 10 * r + c) for c in range(4)] for r in range(4)]
        put(fppd, "model/Star/data", bytes(v for row in picture for px in row for v in px))
        want = b"".join(bytes(picture[cells[n][0]][cells[n][1]]) if n in cells else bytes(3) for n in range(1, 8))
        wait_output(fppd, rx, lambda f: f[:21] == want, f"each node in its own colour, {want.hex()}")
        lit = {(r, c) for r in range(4) for c in range(4) if any(raw_data("Star")[(r * 4 + c) * 3:][:3])}
        assert lit == set(cells.values()), "the gaps of the model hold a colour"


def test_a_sparse_custom_model_too_big_for_its_layers_keeps_the_first(fppd):
    """A sparse custom model whose layers come to more than 600 x 600 cells
    keeps its first layer, and one that is too big even so is left out with
    the reason, without the models beside it."""
    setup(fppd, [custom("Deep", "1,0,0;2,399,399;3,0,1,5", 9),
                 custom("Vast", "1,0,0;2,4000,4000", 6, start=31), matrix("M", start=61, width=2, height=1)])
    with DdpReceiver(150) as rx:
        fppd.start()
        assert sorted(names(fppd)) == ["Deep", "M"]
        assert "'Vast' is not usable: custom model is 4001x4001, too large" in fppd.log(), fppd.tail()
        assert not os.path.exists("/dev/shm/FPP-Model-Data-Vast"), "the dropped model left its shared memory behind"
        assert len(raw_data("Deep")) == 400 * 400 * 3
        fill(fppd, "Deep", [9, 8, 7])
        fill(fppd, "M", [1, 2, 3])
        wait_output(fppd, rx, lambda f: f[:9] == bytes([9, 8, 7] * 2 + [0] * 3) and f[60:66] == bytes([1, 2, 3] * 2),
                    "the first layer's nodes and the other model")


def test_each_damaged_model_is_left_out_alone(fppd):
    """A models file with one definition of each damaged kind: each is left
    out with the reason in the log, and the good models on either side of
    them work."""
    damaged = {
        "TooHigh": (matrix("TooHigh", start=5000000000), "a numeric field is not a number"),
        "ListCount": (dict(matrix("ListCount"), ChannelCount=[1]), "a numeric field is not a number"),
        "ManyPerNode": (matrix("ManyPerNode", cpn=33), "ChannelCountPerNode 33 is out of range"),
        "NoPerNode": (dict(matrix("NoPerNode"), ChannelCountPerNode=-3), "ChannelCountPerNode -3 is out of range"),
        "NoSize": ({"Name": "NoSize", "Type": "FB", "Width": 0, "Height": 0, "Device": "fb1"}, "size 0x0"),
        "HugeSize": ({"Name": "HugeSize", "Type": "FB", "Width": 65536, "Height": 65536, "Device": "fb1"},
                     "size 65536x65536"),
        "ListData": (custom("ListData", [[1, 0, 0]], 9), "custom model data is not text"),
    }
    setup(fppd, [matrix("First", start=1, width=2, height=1), dict(matrix("NumberType"), Type=4), *(d for d, _ in damaged.values()),
                 {"Type": "Sub"}, matrix("Last", start=31, width=2, height=1)])
    with DdpReceiver(150) as rx:
        fppd.start()
        assert sorted(names(fppd)) == ["First", "Last"]
        log = fppd.log()
        unsaid = [n for n, (_, why) in damaged.items() if f"'{n}' is not usable: {why}" not in log]
        assert not unsaid, f"no reason logged for {unsaid}:\n{fppd.tail()}"
        fill(fppd, "First", [1, 2, 3])
        fill(fppd, "Last", [4, 5, 6])
        wait_output(fppd, rx, lambda f: f[:6] == bytes([1, 2, 3] * 2) and f[30:36] == bytes([4, 5, 6] * 2),
                    "both good models on the wire")


def test_numbers_written_as_text_are_read(fppd):
    """A model saved with its numbers in quotes, and with blank or true for
    some, is the model the numbers describe."""
    setup(fppd, [dict(matrix("M", width=5, height=2), StartChannel="31", ChannelCount="30", StringCount="2",
                      ChannelCountPerNode="", StrandsPerString=True)])
    with DdpReceiver(150) as rx:
        fppd.start()
        model = fppd.get("/overlays/model/M")
        assert (model["width"], model["height"]) == (5, 2), model
        fill(fppd, "M", [1, 2, 3])
        wait_output(fppd, rx, lambda f: f == bytes(30) + bytes([1, 2, 3] * 10) + bytes(90), "the model's channels")


def test_a_damaged_line_of_the_old_models_file_is_left_out_alone(fppd):
    """Converting the old Channel Memory Maps file: lines cut short anywhere,
    comments and lines with no channels are left out, and the models on
    either side of them are converted, vertical ones too."""
    good = "Tree,1,30,horizontal,TL,2,1\n"
    fppd.write("channelmemorymaps", "# a comment\n" + good + "\n".join(
        ["", "Cut1", "Cut2,31", "Cut3,31,30", "Cut4,31,30,horizontal", "Cut5,31,30,horizontal,TL",
         "Cut6,31,30,horizontal,TL,2", "NoStart,0,30,horizontal,TL,2,1", "NoCount,31,0,horizontal,TL,2,1"])
        + "\nArch,31,30,vertical,BR,2,1\n")
    fppd.start()
    sizes = {m["Name"]: (m["width"], m["height"]) for m in fppd.get("/overlays/models")}
    assert sizes == {"Tree": (5, 2), "Arch": (2, 5)}
    assert not os.path.exists(os.path.join(fppd.media, "channelmemorymaps"))
