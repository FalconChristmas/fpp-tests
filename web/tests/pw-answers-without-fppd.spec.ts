import { test, expect } from './fixtures';
import { newTarget, RecoveryTarget, targetAvailable } from './recovery-target';

// The network audio pages ask fppd what its streams are doing.  With fppd
// stopped each endpoint must say so in the shape its page reads
// (www/api/controllers/pipewire.php): no clock offset taken for a locked
// one, no SDP made up for a stream that is not sent, and a save or a level
// that could not be handed to fppd not answered as done.  The second player
// and how its fppd is stopped are recovery-without-fppd.spec.ts's.

test.skip(!targetAvailable(), "needs run-web.sh's player, or a device (FPP_TESTS_DEVICE)");
test.describe.configure({ timeout: 300_000 });

const AES67 = '/home/fpp/media/config/pipewire-aes67-instances.json';

function call(peer: RecoveryTarget, method: string, path: string, body?: unknown): { status: number; json: any } {
  if (body !== undefined) peer.writeFile('/tmp/fpp-tests-body', JSON.stringify(body));
  const data = body !== undefined ? "-H 'Content-Type: application/json' --data-binary @/tmp/fpp-tests-body " : '';
  const out = peer.sh(`curl -s -w '\\n%{http_code}' --max-time 90 -X ${method} ${data}'http://127.0.0.1/api/${path}' || true`);
  const nl = out.trimEnd().lastIndexOf('\n');
  return { status: Number(out.slice(nl + 1)), json: JSON.parse(out.slice(0, nl)) };
}

test('with fppd stopped, the AES67, Opus, RTSP and bridge answers say it is not there', () => {
  const peer = newTarget('pwanswers');
  try {
    // The controls: with fppd up none of these is its stopped answer.
    expect(call(peer, 'GET', 'pipewire/aes67/status').json.ptp?.portState).not.toBe('fppd not responding');
    expect(call(peer, 'GET', 'pipewire/aes67/sdp').status).toBe(200);
    expect(call(peer, 'GET', 'pipewire/rtspoutputs/status').json.reason).not.toBe('unreachable');
    expect(call(peer, 'GET', 'channel/input/stats').json.status).not.toMatch(/ERROR/);
    expect(call(peer, 'POST', 'pipewire/audio/stream/volume', { slot: 2, volume: 60 }).json).toMatchObject({ status: 'OK', slot: 2 });

    peer.stopFppd();
    const aes67 = call(peer, 'GET', 'pipewire/aes67/status');
    expect(aes67.status).toBe(200);
    // An offset that is not known is null: 0 would read as a locked clock.
    expect(aes67.json).toMatchObject({ pipelines: [], discoveredStreams: [], ptp: { synced: false, offsetNs: null, portState: 'fppd not responding' } });
    const sdp = call(peer, 'GET', 'pipewire/aes67/sdp');
    expect(sdp.status).toBe(503);
    expect(sdp.json).toMatchObject({ status: 'ERROR', streams: [], message: expect.stringContaining('fppd is not responding') });
    expect(call(peer, 'GET', 'pipewire/aes67/sdp/1')).toEqual({ status: 503, json: { status: 'ERROR', message: 'fppd is not responding' } });
    expect(call(peer, 'GET', 'pipewire/opusrtp/status').json).toEqual({ pipelines: [], active: false });
    expect(call(peer, 'GET', 'pipewire/rtspoutputs/status').json).toEqual({ active: false, mounts: [], unavailable: true, reason: 'unreachable' });
    expect(call(peer, 'GET', 'channel/input/stats').json).toEqual({ status: 'ERROR: FPPD may be down', universes: [] });

    const level = call(peer, 'POST', 'pipewire/audio/stream/volume', { slot: 2, volume: 70 }).json;
    expect(level).toMatchObject({ status: 'error', slot: 2, message: expect.stringContaining('fppd did not accept the slot volume command') });
    peer.writeFile(AES67, JSON.stringify({ instances: [{ id: 1, name: 'Yard', enabled: true, mode: 'send', multicastIP: '239.69.0.1', port: 5004, channels: 2 }] }));
    expect(call(peer, 'POST', 'pipewire/aes67/apply').json).toMatchObject({ status: 'ERROR', message: expect.stringContaining('Could not reach fppd on port 32322') });
    peer.sh(`rm -f ${AES67} /etc/pipewire/pipewire.conf.d/9*-fpp-*.conf`);

    expect(peer.startFppd(120)).toBe('running');
  } finally {
    const verdict = peer.finish();
    expect.soft(verdict.ok, verdict.detail).toBe(true);
  }
});
