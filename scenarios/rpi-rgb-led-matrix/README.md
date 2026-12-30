Unmodified files of https://github.com/hzeller/rpi-rgb-led-matrix at 41809e40e912b7f278ad34046f20abf5609b2b07,
the commit fpp's submodule pins: its public headers and its table of wiring pinouts (GPL v2, see COPYING).

`scenarios/rgbpanels.py` compiles fpp's RGBMatrix output against them, with `fakergbmatrix.cpp` in place of the library
itself. They are here because the tree under test is an export with no submodules, and a run has no network to fetch
one. A tree that has the submodule uses its own copy instead. When fpp moves the submodule, copy these files again.
