import { test, expect } from './fixtures';
import { container } from './container';
import { SecondPlayer } from './second-player';

// Saving a setting, a plugin's setting, the schedule and the channel outputs
// when the media partition has no room: the save says that it failed, and
// what was there is still whole.  On a second player whose media folder is
// moved to an 8 MB filesystem and filled to the last byte, with the settings
// file just under one 4 KB block, so that the new setting is what no longer
// fits.
//
// Coverage, not a red check: no fix is behind it.

test.skip(!container, "starts a second player next to run-web.sh's");

const SMALL = '/small';
const SETTINGS = `${SMALL}/settings`;
const PLUGIN = `${SMALL}/config/plugin.fpp-tests-full`;
const SCHEDULE = `${SMALL}/config/schedule.json`;
const OUTPUTS = `${SMALL}/config/co-universes.json`;
const BLOCK = 4096;

let peer: SecondPlayer;
let base = '';
test.beforeAll(() => {
  test.setTimeout(240_000);
  peer = new SecondPlayer('settings-full').start(180_000, {}, ['--tmpfs', `${SMALL}:rw,size=8m,mode=0777`]);
  // PHP finds the media folder in media_root.txt; this player's /opt/fpp/www is its own.
  peer.sh(`cp -a /home/fpp/media/. ${SMALL}/ && ln -sfn ${SMALL} /home/fpp/media && printf ${SMALL} > /opt/fpp/www/media_root.txt`);
  base = peer.sh(`cat ${SETTINGS}`);
});
test.afterAll(() => {
  const verdict = peer.stop();
  expect.soft(verdict.ok, verdict.detail).toBe(true);
});

// Settings of the user's own, then one that pads the file to 40 bytes short of a block.
function padded(start: string) {
  const head = `${start.replace(/\n*$/, '\n')}fppTestsPad = "`;
  const tail = '"\nfppTestsLast = "keep me"\n';
  return head + 'p'.repeat(BLOCK - 40 - Buffer.byteLength(head + tail)) + tail;
}
const free = () => Number(peer.sh(`df -Pk ${SMALL} | awk 'NR==2 {print $4}'`));
const fill = () => {
  peer.sh(`cat /dev/zero > ${SMALL}/filler 2>/dev/null; true`);
  expect(free(), 'the disk is not full, so this proves nothing').toBe(0);
};
test.beforeEach(() => {
  peer.sh(`rm -f ${SMALL}/filler`);
  peer.writeFile(SETTINGS, padded(`HostDescription = "short"\n${base.replace(/^HostDescription .*\n/m, '')}`));
  peer.writeFile(PLUGIN, padded('Words = "short"\nColour = "red"\n'));
});

const send = (method: string, path: string, body: string) => {
  peer.writeFile('/tmp/body', body);
  const out = peer.sh(`curl -s --max-time 30 -w '\\n%{http_code}' -X ${method} -H 'Content-Type: application/json' --data-binary @/tmp/body 'http://127.0.0.1${path}'`);
  const cut = out.lastIndexOf('\n');
  return { status: Number(out.slice(cut + 1)), text: out.slice(0, cut) };
};
const VALUE = 'a description that takes the file past the end of its block, and so on';

for (const [what, path, file] of [
  ['a setting', '/api/settings/HostDescription', SETTINGS],
  ["a plugin's setting", '/api/plugin/fpp-tests-full/settings/Words', PLUGIN],
] as const) {
  test(`${what} saved on a full disk is a 500, and saves once there is room`, () => {
    const before = peer.sh(`cat ${file}`);
    fill();
    const r = send('PUT', path, VALUE);
    expect(r.status, r.text).toBe(500);
    expect(JSON.parse(r.text).status).toBe('ERROR');
    // The control: the same save with room.
    peer.sh(`rm -f ${SMALL}/filler`);
    peer.writeFile(file, before);
    expect(send('PUT', path, VALUE).status).toBe(200);
    const after = peer.sh(`cat ${file}`);
    expect(after).toContain(VALUE);
    expect(after).toContain('fppTestsLast = "keep me"');
  });

  // The setting is already there and gets longer, which moves the rest along.
  test(`${what} that does not fit on a full disk costs none of the others`, () => {
    test.fail(true, 'the file is emptied and written in place, so what does not fit is lost');
    const before = peer.sh(`cat ${file}`);
    fill();
    const r = send('PUT', path, VALUE);
    if (r.status !== 500) throw new Error(`not refused: ${r.status} ${r.text}`);
    const after = peer.sh(`cat ${file}`);
    expect(after, 'the last setting in the file is gone').toContain('fppTestsLast = "keep me"');
    expect(after === before, `${before.length} bytes became ${after.length}`).toBe(true);
  });
}

test('a setting can still be removed on a full disk, and the rest stay', () => {
  fill();
  peer.writeFile('/tmp/del.php', "<?php\n$skipJSsettings = 1;\nchdir('/opt/fpp/www');\nrequire_once 'config.php';\nrequire_once 'common.php';\n" +
    "echo 'removed=', DeleteSettingFromFile('fppTestsPad') ? 'yes' : 'no', \"\\n\";\n");
  expect(peer.sh('php /tmp/del.php')).toContain('removed=yes');
  const after = peer.sh(`cat ${SETTINGS}`);
  expect(after).not.toContain('fppTestsPad');
  expect(after).toContain('fppTestsLast = "keep me"');
});

const OLD_OUTPUTS = JSON.stringify({ channelOutputs: [{ type: 'universes', enabled: 0, startChannel: 1, channelCount: -1, universes: [] }] }, null, 4);
const newOutputs = () => ({ channelOutputs: [{ type: 'universes', enabled: 0, startChannel: 1, channelCount: -1, universes: Array.from({ length: 40 }, (_, i) => ({
  active: 1, description: `line ${i}`, id: i + 1, startChannel: 1 + i * 512, channelCount: 512, type: 0, address: '', priority: 0, monitor: 0, deDuplicate: 0 })) }] });

test('a schedule that does not fit is refused, and the old one is whole', () => {
  const old = '[]\n';
  peer.writeFile(SCHEDULE, old);
  fill();
  const entries = Array.from({ length: 60 }, (_, i) => ({ enabled: 0, sequence: 0, day: 7, startTime: '17:00:00', endTime: '22:00:00',
    startTimeOffset: 0, endTimeOffset: 0, repeat: 1, startDate: '2026-12-01', endDate: '2026-12-31', stopType: 0, playlist: `night ${i}` }));
  const r = send('POST', '/api/schedule', JSON.stringify(entries));
  expect(r.status, r.text.slice(0, 200)).toBe(500);
  expect(peer.sh(`cat ${SCHEDULE}`)).toBe(old);
  expect(peer.sh(`ls ${SMALL}/config | grep '^schedule.json.tmp' || true`), 'half a file is left behind').toBe('');
});

test('channel outputs that do not fit leave the old ones whole, and save once there is room', () => {
  peer.writeFile(OUTPUTS, OLD_OUTPUTS);
  fill();
  send('POST', '/api/channel/output/universeOutputs', JSON.stringify(newOutputs()));
  expect(peer.sh(`cat ${OUTPUTS}`)).toBe(OLD_OUTPUTS);
  expect(peer.sh(`ls ${SMALL}/config | grep '^co-universes.json.tmp' || true`)).toBe('');
  peer.sh(`rm -f ${SMALL}/filler`);
  const r = send('POST', '/api/channel/output/universeOutputs', JSON.stringify(newOutputs()));
  expect(r.status).toBe(200);
  expect(JSON.parse(peer.sh(`cat ${OUTPUTS}`)).channelOutputs[0].universes).toHaveLength(40);
});

for (const [what, path, file] of [
  ['channel outputs', 'universeOutputs', 'co-universes.json'],
  ['output processors', 'processors', 'outputprocessors.json'],
] as const) {
  test(`${what} that could not be saved are said not to be`, () => {
    test.fail(true, 'the write\'s result is not looked at, and the answer is a 200 with what was there before');
    const body = what === 'channel outputs' ? newOutputs()
      : { outputProcessors: Array.from({ length: 60 }, (_, i) => ({ type: 'Brightness', active: 0, start: 1 + i, count: 1, brightness: 50, gamma: 1, description: `row ${i}` })) };
    peer.writeFile(OUTPUTS, OLD_OUTPUTS);
    fill();
    const r = send('POST', `/api/channel/output/${path}`, JSON.stringify(body));
    if (peer.sh(`cat ${SMALL}/config/${file} 2>/dev/null || true`).includes(what === 'channel outputs' ? 'line 39' : 'row 59')) {
      throw new Error('it was saved, so this proves nothing');
    }
    expect(r.status, r.text.slice(0, 200)).toBeGreaterThanOrEqual(400);
  });
}
