"""Pixel overlay model definitions as other programs write them: xLights'
sparse custom models, files edited by hand, damaged ones, and the old Channel
Memory Maps file."""

from ddp import DdpReceiver
from test_overlays import put, raw_data, setup, wait_output


def custom(name, cells, channels, start=1, cpn=3, **extra):
    """A custom model in xLights' sparse form, "node,row,col[,layer];..."."""
    return dict({"Name": name, "Type": "Channel", "StartChannel": start, "ChannelCount": channels,
                 "ChannelCountPerNode": cpn, "Orientation": "custom", "StartCorner": "TL",
                 "StringCount": 1, "StrandsPerString": 1, "compressedData": cells}, **extra)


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
