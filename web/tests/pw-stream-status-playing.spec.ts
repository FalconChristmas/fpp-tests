import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { sinkNode, standInPwDump, cleanupPipeWire } from './pw-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';

// GET /api/pipewire/audio/stream/status, which the stream slots on the audio
// pages show: slot 1 is what fppd is playing, with its times.  (The control
// API's own list of the slots is pw-control-streams.spec.ts's.)

test.skip(!container, 'plays a file inside the run-web.sh container');

const MUSIC = '/home/fpp/media/music/fpp-tests-slot.wav';
const PLAYLIST = 'fpp-tests-slot';
let restore: () => void;
test.beforeEach(() => {
  // Played through PipeWire, whatever an earlier spec left fppd's backend at.
  restore = snapshotSettings();
  setSettingInFile('MediaBackend', 'pipewire');
});
test.afterEach(() => { restore(); cleanupPipeWire(); });

test('slot 1 has the file fppd is playing and its times, and the others stay idle', async ({ request }) => {
  const slots = async () => {
    const b = await (await request.get('/api/pipewire/audio/stream/status')).json();
    return (Array.isArray(b) ? b : b.streams ?? b.slots) as any[];
  };
  // Something that is not a node is in every real graph.
  standInPwDump([{ id: 1, type: 'PipeWire:Interface:Core', info: {} }, sinkNode(30, 'fpp_group_yard')]);
  expect((await slots())[0]).toMatchObject({ slot: 1, status: 'idle', mediaFilename: '' });
  inPlayer('php', '-r', `$n = 44100 * 2 * 60; file_put_contents('${MUSIC}', 'RIFF' . pack('V', 36 + $n) . 'WAVEfmt ' . pack('VvvVVvv', 16, 1, 1, 44100, 88200, 2, 16) . 'data' . pack('V', $n) . str_repeat("\\0", $n));`);
  try {
    const saved = await request.post(`/api/playlist/${PLAYLIST}`, { data: {
      name: PLAYLIST, version: 3, repeat: 0, loopCount: 0, empty: false, desc: '', leadIn: [], leadOut: [],
      mainPlaylist: [{ type: 'media', enabled: 1, playOnce: 0, mediaName: 'fpp-tests-slot.wav', videoOut: '--Default--' }],
    } });
    expect(saved.ok(), await saved.text()).toBe(true);
    await request.post('/api/command', { data: { command: 'Start Playlist', args: [PLAYLIST, 'false', 'false'] } });
    await expect.poll(async () => (await slots())[0].mediaFilename, { timeout: 15_000 }).toBe('fpp-tests-slot.wav');
    const now = await slots();
    expect(now[0].status).toBe('playing');
    expect(now[0].secondsElapsed + now[0].secondsRemaining).toBeGreaterThan(55);
    expect(now.slice(1).map((s) => [s.status, s.mediaFilename])).toEqual(Array(4).fill(['idle', '']));
  } finally {
    await request.post('/api/command', { data: { command: 'Stop Now', args: [] } });
    await request.delete(`/api/playlist/${PLAYLIST}`);
    inPlayer('rm', '-f', MUSIC);
  }
});
