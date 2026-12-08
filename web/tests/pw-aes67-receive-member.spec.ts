import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { settleAfterApply } from './pipewire-conf';
import { CONFIG, cleanupPipeWire, readFile, writeFile } from './pw-helpers';
import { stopPipeWire } from './pw-live';
import { loadGeneratedConf, standInNode } from './pw-load';
import { setSettingInFile, snapshotSettings } from './settings-file';

// An AES67 Receive member of an input group (mix bus), from the generated
// config to the live controls.  Regression: 448534b9a, the follow-up to
// #3238 (80febf7ae).  The receiving end is a real PipeWire loading the conf
// (pw-load.ts), with a null source standing in for the aes67_<name>_recv node
// fppd makes from the network stream.

test.skip(!container, 'reads the generated config and runs a real PipeWire inside the run-web.sh container');

const AES67 = `${CONFIG}/pipewire-aes67-instances.json`;
const IG_CONF = '/etc/pipewire/pipewire.conf.d/96-fpp-input-groups.conf';

let restoreSettings: () => void;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  setSettingInFile('MediaBackend', 'pipewire');
});
test.afterEach(async ({ request }) => {
  stopPipeWire();
  cleanupPipeWire();
  inPlayer('rm', '-f', AES67);
  restoreSettings();
  await settleAfterApply(request);
});

function rx(id: number, name: string, extra: object = {}) {
  return { id, name, mode: 'receive', enabled: true, sapEnabled: false, multicastIP: `239.69.0.${40 + id}`, port: 5004, channels: 2, ...extra };
}

async function applyInputGroups(request: APIRequestContext, inputGroups: unknown[]): Promise<string> {
  const save = await request.post('/api/pipewire/audio/input-groups', { data: { inputGroups } });
  expect(save.ok(), await save.text()).toBe(true);
  const apply = await request.post('/api/pipewire/audio/input-groups/apply', { timeout: 120_000 });
  expect(apply.ok(), await apply.text()).toBe(true);
  await settleAfterApply(request);
  return readFile(`${CONFIG}/pipewire-input-groups.conf`);
}

// Each loopback the conf declares: its node.name, description and capture target.
function loopbacks(conf: string) {
  const re = /node\.name = "(fpp_loopback_[^"]*)"\s*node\.description = "([^"]*)"\s*capture\.props = \{\s*node\.target = "([^"]*)"/g;
  return [...conf.matchAll(re)].map((m) => ({ name: m[1], desc: m[2], target: m[3] }));
}

test("an unnamed AES67 receive member's fader and mute find the loopback the conf names", async ({ request }) => {
  // The UI saves a new member with name "" and the AES67 picker set only its
  // instance.  #3238 then named the loopback after the instance
  // (fpp_loopback_ig1_rx_desk__aes67_), while the volume API, the control
  // facade, the level restore and the status view all derive it from the
  // member's own name, fpp_loopback_ig1_ -- so the member's fader answered
  // "Loopback node ... not found".  The instance name now labels the
  // description only.
  test.setTimeout(180_000);
  writeFile(AES67, { ptpEnabled: false, ptpInterface: 'lo', instances: [rx(1, 'Rx Desk')] });
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Out', enabled: true, channels: 2, members: [] }] });
  const conf = await applyInputGroups(request, [{ id: 1, name: 'Net Bus', enabled: true, channels: 2, outputs: [1],
    members: [{ type: 'aes67_receive', instanceId: '1', name: '', volume: 100, mute: false }] }]);
  const lb = loopbacks(conf);
  expect(lb, conf).toHaveLength(1);
  expect(lb[0].target).toBe('aes67_rx_desk_recv');
  expect(lb[0].desc).toBe('Rx Desk (AES67) → Net Bus');

  loadGeneratedConf([standInNode('fpp_group_out'), standInNode('aes67_rx_desk_recv', { mediaClass: 'Audio/Source' })],
    [`input.${lb[0].name}`, `output.${lb[0].name}`]);

  const fader = await request.post('/api/pipewire/audio/input-groups/volume', { data: { groupId: 1, memberIndex: 0, volume: 40 } });
  expect(fader.ok(), await fader.text()).toBe(true);
  const body = await fader.json();
  expect(body.status, JSON.stringify(body)).toBe('OK');
  expect(body.nodeName).toBe(lb[0].name);

  const mute = await request.post('/api/pipewire/control/input-groups/1/members/0/mute', { data: { mute: true } });
  expect(mute.ok(), await mute.text()).toBe(true);
  expect(await mute.json()).toMatchObject({ status: 'OK', applied: true });
});

test('a member of a send-only AES67 instance gets no loopback, and missing instance fields take fppd\'s defaults', async ({ request }) => {
  // fppd runs a receive pipeline only for mode receive or both, and reads a
  // missing name as "AES67", enabled as true and mode as "send"
  // (AES67Manager::LoadConfig).  The member of a send-only instance targeted
  // an aes67_<name>_recv node that never exists.
  writeFile(AES67, { ptpEnabled: false, ptpInterface: 'lo', instances: [
    rx(1, 'Tx Only', { mode: 'send' }),
    { id: 2, mode: 'receive', multicastIP: '239.69.0.42', port: 5004, channels: 2 },
    rx(3, 'Duplex', { mode: 'both' }),
  ] });
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Out', enabled: true, channels: 2, members: [] }] });
  const conf = await applyInputGroups(request, [{ id: 1, name: 'Net Bus', enabled: true, channels: 2, outputs: [1], members: [
    { type: 'aes67_receive', instanceId: '1', name: 'Send only', volume: 100 },
    { type: 'aes67_receive', instanceId: '2', name: 'Defaults', volume: 100 },
    { type: 'aes67_receive', instanceId: '3', name: 'Both ways', volume: 100 },
  ] }]);
  expect(loopbacks(conf).map((l) => [l.name, l.target]), conf).toEqual([
    ['fpp_loopback_ig1_defaults', 'aes67_aes67_recv'],
    ['fpp_loopback_ig1_both_ways', 'aes67_duplex_recv'],
  ]);
});

test('renaming an AES67 receive instance and applying AES67 retargets the bus member', async ({ request }) => {
  // The input-groups conf names the receive node after the instance, but the
  // AES67 apply only compared the output-groups conf, which a receive
  // instance does not touch: after a rename the bus still targeted the old
  // node and went silent until input groups were applied again by hand.
  test.setTimeout(240_000);
  writeFile(AES67, { ptpEnabled: false, ptpInterface: 'lo', instances: [rx(1, 'Stream A')] });
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Out', enabled: true, channels: 2, members: [] }] });
  // The output groups applied first, so their conf is current: a missing one
  // makes the AES67 apply rebuild everything whatever the receive side does.
  const og = await request.post('/api/pipewire/audio/groups/apply', { timeout: 120_000 });
  expect(og.ok(), await og.text()).toBe(true);
  await settleAfterApply(request);
  const first = await applyInputGroups(request, [{ id: 1, name: 'Net Bus', enabled: true, channels: 2, outputs: [1],
    members: [{ type: 'aes67_receive', instanceId: '1', name: 'Net in', volume: 100 }] }]);
  // The control: the member targets the instance's current node.
  expect(loopbacks(first).map((l) => l.target), first).toEqual(['aes67_stream_a_recv']);

  const save = await request.post('/api/pipewire/aes67/instances',
    { data: { ptpEnabled: false, ptpInterface: 'lo', instances: [rx(1, 'Stage')] } });
  expect(save.ok(), await save.text()).toBe(true);
  await request.post('/api/pipewire/aes67/apply', { timeout: 120_000 });
  await settleAfterApply(request);

  const after = readFile(IG_CONF);
  expect(loopbacks(after).map((l) => l.target), `the input groups were not rebuilt for the renamed receiver:\n${after}`)
    .toEqual(['aes67_stage_recv']);
});
