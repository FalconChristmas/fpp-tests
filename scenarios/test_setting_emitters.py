"""The PHP setting emitters in www/common.php: the inline script a setting's
control is printed with. Rendered from the real source with php -r, without
a web server: the emitter functions and the helpers they call are lifted
out of common.php, as test_backup_password_redaction.py does."""

import os
import re
import subprocess

import pytest

FUNCTIONS = ["SettingCallbackStatement", "IfSettingEqualPrint", "IfSettingInListPrint",
             "PrintSettingChildrenFunction", "PrintSettingSelectInternal", "PrintSettingSelect"]

# Lifts top-level functions out of a PHP file with PHP's own tokenizer: the
# emitters echo JavaScript (braces, even "function" at column 0) inside
# strings, which a text search mistakes for code; a string is one token.
LIFT = r"""<?php
function lift($file, $names) {
    $toks = token_get_all(file_get_contents($file));
    $out = "";
    $n = count($toks);
    for ($i = 0; $i < $n; $i++) {
        if (!is_array($toks[$i]) || $toks[$i][0] != T_FUNCTION) continue;
        $j = $i + 1;
        while ($j < $n && is_array($toks[$j]) && $toks[$j][0] == T_WHITESPACE) $j++;
        if (!is_array($toks[$j]) || $toks[$j][0] != T_STRING || !in_array($toks[$j][1], $names)) continue;
        $depth = 0; $code = ""; $started = false;
        for ($k = $i; $k < $n; $k++) {
            $t = $toks[$k];
            $txt = is_array($t) ? $t[1] : $t;
            $code .= $txt;
            if (!is_array($t) || in_array($t[0], [T_CURLY_OPEN, T_DOLLAR_OPEN_CURLY_BRACES])) {
                if ($txt == "{" || is_array($t)) { $depth++; $started = true; }
                elseif ($txt == "}") { $depth--; if ($started && $depth == 0) break; }
            }
        }
        $out .= $code . "\n";
        $i = $k;
    }
    return $out;
}
$settings = ["uiLevel" => 0];
$pluginSettings = [];
function PrintToolTip($s) {}
eval(lift($argv[1], json_decode($argv[2], true)));
"""


def render(tmp_path, call):
    """What `call` (PHP, e.g. a PrintSettingSelect(...)) prints, with the
    emitters lifted from the tree's www/common.php."""
    tree = os.environ.get("FPP_TREE")
    assert tree, "FPP_TREE not set"
    php = tmp_path / "emit.php"
    php.write_text(LIFT + call + "\n")
    import json
    r = subprocess.run(["php", str(php), os.path.join(tree, "www", "common.php"), json.dumps(FUNCTIONS)],
                       capture_output=True, text=True, timeout=30)
    if r.returncode and "Call to undefined function" in r.stderr + r.stdout:
        pytest.skip(f"the emitter calls a helper this test doesn't lift: {(r.stderr + r.stdout)[-200:]}")
    assert r.returncode == 0, r.stderr or r.stdout
    return r.stdout


CHILDREN = "['children' => ['1' => ['ChildSetting']]]"


@pytest.mark.parametrize("callback", ["ShowBanner()", "ShowBanner();", "ShowBanner"])
def test_a_select_with_a_callback_and_children_prints_a_valid_statement(tmp_path, callback):
    """A select setting with children whose change callback is a call
    written out ("ShowBanner()"), one ending in ";", or a bare function name
    runs it as one statement ending in ";" before updating its children.

    Regression: fpp fc425347c. A callback ending in ")" was printed
    without a ";", straight before "UpdateXChildren(0);" -- a syntax error
    that kills the control's whole inline script, so it silently stopped
    saving -- and one ending in ";" had "('X');" appended after it."""
    out = render(tmp_path, "PrintSettingSelect('Mode', 'TestMode', 0, 0, '0', ['A' => '0', 'B' => '1'], "
                           f"'', '{callback}', '', {CHILDREN});")
    assert "UpdateTestModeChildren(0)" in out, out[-1500:]
    want = "ShowBanner('TestMode');" if callback == "ShowBanner" else "ShowBanner();"
    stmt = re.search(r"ShowBanner[^\n]*", out).group(0)
    assert stmt.startswith(want), f"the callback was printed as {stmt!r}"
    assert not re.search(r"\)\s*Update", out), "a callback runs straight into the children update"
    assert "('TestMode');('" not in out and ";('TestMode')" not in out, stmt
