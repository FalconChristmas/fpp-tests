import { test, expect } from './fixtures';
import { container } from './container';
import { StandIn } from './standin-http';

// GET /api/channel/output/<file>?ip=<peer> asks the peer (MultiSync's channel
// views).  A real peer's answer is multisync-remote-views.spec.ts's; this is
// something at the address that is no FPP.

test.skip(!container, 'runs a stand-in peer next to the run-web.sh container');

test('an answer that is not JSON is said to be invalid, not passed on as an empty config', async ({ request }) => {
  const URL = '/api/channel/output/universeOutputs';
  const peer = StandIn.sibling('co-garbage', { [URL]: { body: '<html>router login</html>', contentType: 'text/html' } });
  try {
    peer.start();
    const ask = async () => (await request.get(`${URL}?ip=${peer.address}`)).json();
    expect(await ask()).toEqual({ status: 'ERROR: Invalid response from remote system' });
    peer.routes({ [URL]: { json: { channelOutputs: [] } } });
    expect(await ask()).toEqual({ channelOutputs: [] });
    peer.routes({});
    expect(await ask()).toEqual({ status: 'ERROR: Could not reach remote system' });
  } finally {
    peer.stop();
  }
});
