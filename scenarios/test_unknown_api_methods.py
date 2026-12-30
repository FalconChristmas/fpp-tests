"""fppd's own API answers a request it has no endpoint for."""

import json
import urllib.error

import pytest


@pytest.mark.parametrize("method,path", [("PUT", "/fppd/nothing"), ("PUT", "/fppd/status"),
                                         ("POST", "/player"), ("PUT", "/player/nothing")])
def test_a_method_with_no_endpoint_is_a_404_that_changes_nothing(fppd, method, path):
    """A PUT under /fppd, or a POST or PUT under /player, neither of which has
    any endpoints, gets a 404 at once; under /fppd its JSON names the path.

    Coverage, not a red check: no fix is behind it."""
    fppd.start()
    with pytest.raises(urllib.error.HTTPError) as e:
        fppd.request(method, path, {"volume": 1})
    assert e.value.code == 404
    if path.startswith("/fppd/"):
        body = json.loads(e.value.body)
        assert body["Status"] == "ERROR" and path[1:] in body["Message"], body
    assert fppd.get("/fppd/status")["status_name"] == "idle"
