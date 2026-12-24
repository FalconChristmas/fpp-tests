"""fppoled on a character LCD (16x2 or 20x4) behind an I2C GPIO expander: the
text an HD44780 holds after what fppoled did to its pins (fakelcd.c), for each
LCD that LEDDisplayType can name. In run.sh's container only.
"""

import pytest

import oled
from oled import char_lcd, fppd_stand_in, network, panel, web_stand_in  # noqa: F401 -- fixtures
from test_oled_status import HOST, SHOW, SHOW_LINES

SIZES = pytest.mark.parametrize("display", [11, 12, 13, 14, 15],
                                ids=["16x2-0x20", "16x2-0x3F", "20x4-0x3F", "16x2-0x27", "20x4-0x27"])


def boot(panel, lcd, display, **kw):
    env = dict(lcd.env, **kw.pop("extra_env", {}))
    panel.boot(display=display, ssd1306=False, preload=[*kw.pop("preload", ()), *lcd.preload], extra_env=env, **kw)


@SIZES
def test_an_lcd_shows_the_status(panel, network, fppd_stand_in, char_lcd, display):
    """The LCD's expander is registered at its address, its backlight is lit,
    and it shows the status page as text: the host name and the address in
    turn on the first row (without the interface's name where that doesn't
    fit), and under it the lines of the status, one on a
    16x2 and two on a 20x4, going round.

    Regression: 45ddd0801. An LCD that had started was taken for none."""
    network.add("eth7", "198.51.100.7/24")
    fppd_stand_in.say(**SHOW)
    lcd = char_lcd(display)
    boot(panel, lcd, display)
    width, count = lcd.columns, lcd.count

    def cut(line):
        return line[:width].rstrip()
    below = {tuple(cut(SHOW_LINES[(i + n) % 6]) for n in range(2 if count == 4 else 1)) for i in range(6)}
    address = "eth7:198.51.100.7" if width == 20 else "198.51.100.7"
    tops, seen = set(), set()

    def all_seen():
        rows = lcd.rows()
        tops.add(rows[0])
        got = tuple(rows[1:3])
        if got in below:
            seen.add(got)
        return seen == below and {cut(HOST), address} <= tops
    try:
        panel.wait_until(all_seen, timeout=25)
    except AssertionError as e:
        raise AssertionError(f"{seen}\n{tops}\n{lcd.rows()}\n{panel.log()}") from e
    assert lcd.on() == (True, True)
    if count == 4:
        assert lcd.rows()[3] == ""
    chip = "mcp23017" if display == 11 else "pcf8574"
    assert lcd.new_device.read_text() == f"{chip} {lcd.address}"
