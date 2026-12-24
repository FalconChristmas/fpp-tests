import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, exists, readFile, writeFile } from './pw-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';

// scripts/regenerate_pipewire_groups, which fppinit runs (as root) at boot to
// write the PipeWire config from the saved groups again.  Its exit code is
// what tells fppinit to restart PipeWire: 2 for a changed config, 0 for none.
// The groups' own resolving is in pw-groups-node-target.spec.ts.

test.skip(!container, 'runs the regenerate script inside the run-web.sh container');

const D = '/etc/pipewire/pipewire.conf.d';
const OUT = `${D}/97-fpp-audio-groups.conf`, IN = `${D}/96-fpp-input-groups.conf`;
const IN_CACHE = `${CONFIG}/pipewire-input-groups.conf`;
const SIMPLE = `${CONFIG}/pipewire-audio-groups-simple.json`;

let restoreSettings: () => void;
let simple: string | null;
test.beforeEach(() => {
  restoreSettings = snapshotSettings();
  simple = exists(SIMPLE) ? readFile(SIMPLE) : null;
  cleanupPipeWire();
  inPlayer('mkdir', '-p', D);
});
test.afterEach(() => {
  cleanupPipeWire();
  if (simple === null) inPlayer('rm', '-f', SIMPLE);
  else writeFile(SIMPLE, simple);
  restoreSettings();
});

// A member whose card resolved to its sink at the last Apply (nodeTarget),
// which is all there is to go by before PipeWire has started.
const DAC = { cardId: 'DAC', channels: 2, nodeTarget: 'alsa_output.fpp_tests_dac' };
const GROUPS = { groups: [{ id: 1, name: 'Yard', enabled: true, channels: 2, members: [DAC] }] };
const INPUTS = { inputGroups: [{ id: 1, name: 'Stage', enabled: true, channels: 2, outputs: [1],
  members: [{ type: 'capture', cardId: 'MIC', nodeName: 'alsa_input.fpp_tests_mic', name: 'Mic' }] }] };
function regenerate(...args: string[]) {
  const out = inPlayer('sh', '-c', `php /opt/fpp/scripts/regenerate_pipewire_groups ${args.join(' ')} 2>&1; echo "exit $?"`);
  return { out, exit: Number(/exit (\d+)\s*$/.exec(out)?.[1]) };
}

test('a boot whose PipeWire config is gone gets the output and input groups back, and asks for a restart once', () => {
  setSettingInFile('MediaBackend', 'pipewire');
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, GROUPS);
  writeFile(`${CONFIG}/pipewire-input-groups.json`, INPUTS);
  const first = regenerate('--force');
  expect(first.exit, first.out).toBe(2);
  expect(readFile(OUT), first.out).toContain('fpp_group_yard');
  expect(readFile(IN), first.out).toContain('node.name = "fpp_input_stage"');
  expect(readFile(IN)).toContain('node.target = "alsa_input.fpp_tests_mic"');
  expect(readFile(IN_CACHE), 'the copy fppinit restores from').toBe(readFile(IN));

  // Nothing new: no restart, which would cost every boot its seconds.
  const second = regenerate('--force');
  expect(second.exit, second.out).toBe(0);
});

test('a boot in Simple mode takes away the input groups an Advanced setup left', () => {
  setSettingInFile('MediaBackend', 'pipewire-simple');
  writeFile(SIMPLE, { groups: [{ id: 1, name: 'Default', enabled: true, channels: 2, members: [DAC] }] });
  // The Advanced setup, still saved and still loaded.
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, GROUPS);
  writeFile(`${CONFIG}/pipewire-input-groups.json`, INPUTS);
  writeFile(IN, '# fpp-tests left over\n');
  writeFile(IN_CACHE, '# fpp-tests left over\n');
  const r = regenerate('--force');
  expect(r.exit, r.out).toBe(2);
  expect(readFile(OUT)).toContain('fpp_group_default');
  expect(readFile(OUT)).not.toContain('fpp_group_yard');
  expect([exists(IN), exists(IN_CACHE)]).toEqual([false, false]);
  // Kept for when Advanced is chosen again.
  expect(JSON.parse(readFile(`${CONFIG}/pipewire-input-groups.json`))).toEqual(INPUTS);
});
