"""Backup comments for password settings (issue #3230): a saved credential's
value must never appear in the backup comment, and the settings.json lookup
must work from the API's working directory and fail safe when metadata is
missing.

Regression: the OS-password backup entry showed the password in plain text
because GenerateBackupComment() looked up settings.json with a cwd-relative
path (wrong from www/api) and had no fail-safe when the lookup missed. This
also covers the duplicate OS-password backup: the JS change makes the
password/verify pair save once (CheckOSPassword/Verify -> osPasswordChanged
only), so a single setting save produces a single backup; the comment for
that backup must be value-free.
"""

import json
import os
import subprocess


def _extract_function(source, name):
    marker = f"function {name}("
    start = source.index(marker)
    # Walk forward to the opening brace of the function, then match braces.
    brace = source.index("{", start)
    depth = 0
    for i in range(brace, len(source)):
        if source[i] == "{":
            depth += 1
        elif source[i] == "}":
            depth -= 1
            if depth == 0:
                return source[start:i + 1]
    raise AssertionError(f"unterminated function {name}")


def _run_php(tree, tmp_path, setting_name, setting_value, settings_json="REAL"):
    """Run GenerateBackupComment() from the real source against a controlled
    settings.json.

    settings_json="REAL" uses the tree's real www/settings.json.
    settings_json=None means no settings.json file (unreadable/missing).
    Otherwise settings_json is written as the JSON object.
    """
    common = os.path.join(tree, "www", "common.php")
    func = _extract_function(open(common).read(), "GenerateBackupComment")

    # Put the extracted function in a temp "www" dir so __DIR__ points there,
    # and run from a sibling "www/api" cwd so a cwd-relative "./settings.json"
    # lookup would fail the way it did in production.
    fake_www = os.path.join(str(tmp_path), "www")
    fake_api = os.path.join(fake_www, "api")
    os.makedirs(fake_api, exist_ok=True)

    with open(os.path.join(fake_www, "common.php"), "w") as f:
        f.write("<?php\n" + func + "\n")

    settings_path = os.path.join(fake_www, "settings.json")
    if os.path.exists(settings_path):
        os.remove(settings_path)
    if settings_json == "REAL":
        with open(os.path.join(tree, "www", "settings.json")) as src:
            data = src.read()
        with open(settings_path, "w") as f:
            f.write(data)
    elif settings_json is not None:
        with open(settings_path, "w") as f:
            json.dump(settings_json, f)
    # None => leave settings.json absent

    r = subprocess.run(
        ["php", "-r",
         "require $argv[1]; echo GenerateBackupComment($argv[2], $argv[3]);",
         "--",
         os.path.join(fake_www, "common.php"), setting_name, setting_value],
        cwd=fake_api,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert r.returncode == 0, r.stderr or r.stdout
    return r.stdout


def _real_settings(tree):
    with open(os.path.join(tree, "www", "settings.json")) as f:
        return json.load(f)


def test_password_settings_redacted_with_real_settings_json(tmp_path):
    """A password-typed setting's backup comment names the setting but never
    includes the value, even when called from www/api (where a cwd-relative
    lookup fails). Covers the reported osPassword case and the other
    password-typed credentials."""
    tree = os.environ.get("FPP_TREE", "")
    assert tree, "FPP_TREE not set"

    secrets = {
        "osPassword": "SuperSecretOS!",
        "osPasswordVerify": "SuperSecretOS!",
        "password": "SuperSecretUI!",
        "passwordVerify": "SuperSecretUI!",
        "MQTTPassword": "SuperSecretMQTT!",
        "emailpass": "SuperSecretEmail!",
    }
    for name, secret in secrets.items():
        comment = _run_php(tree, tmp_path, name, secret, settings_json="REAL")
        assert secret not in comment, (name, comment)
        # verify fields name the credential, not the verify field
        expected_name = name.replace("Verify", "") if name.endswith("Verify") else name
        assert f"Setting {expected_name} was set." in comment, (name, comment)


def test_redaction_fails_safe_when_settings_json_unreadable(tmp_path):
    """If settings.json cannot be read, credential-looking names must still
    be redacted (never fall through to the old value-including comment)."""
    tree = os.environ.get("FPP_TREE", "")
    assert tree, "FPP_TREE not set"

    # No settings.json present -> unreadable/missing.
    for name, secret in [("osPassword", "leakme"), ("MQTTPassword", "leakme"),
                         ("emailpass", "leakme"), ("SomePSK", "leakme"),
                         ("gitHubPAT", "leakme"), ("emailgpass", "leakme")]:
        comment = _run_php(tree, tmp_path, name, secret, settings_json=None)
        assert secret not in comment, (name, comment)
        assert "was set." in comment, (name, comment)


def test_redaction_fails_safe_when_settings_key_missing(tmp_path):
    """A settings.json with no 'settings' key must not throw or leak the
    value (PHP 8 TypeError / fallthrough)."""
    tree = os.environ.get("FPP_TREE", "")
    assert tree, "FPP_TREE not set"

    for name, secret in [("osPassword", "leakme"), ("MQTTPassword", "leakme")]:
        comment = _run_php(tree, tmp_path, name, secret, settings_json={"notSettings": {}})
        assert secret not in comment, (name, comment)
        assert "was set." in comment, (name, comment)


def test_non_credential_setting_still_includes_value(tmp_path):
    """Redaction is scoped to credentials; a normal setting keeps its value
    in the comment (existing behavior)."""
    tree = os.environ.get("FPP_TREE", "")
    assert tree, "FPP_TREE not set"

    comment = _run_php(tree, tmp_path, "HostName", "myfpp", settings_json="REAL")
    assert "myfpp" in comment, comment
    assert "was set" in comment, comment
