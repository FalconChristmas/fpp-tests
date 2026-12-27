import { test, expect } from './fixtures';
import { container } from './container';
import { CONFIG, cleanupPipeWire, commandLog, sinkNode, standInCommand, standInPwDump, writeFile } from './pw-helpers';
import { callPhp, cleanupAsound } from './fake-asound';

// Every restart of PipeWire puts the saved mix bus levels back
// (RestorePipeWireInputGroupVolumes()).  What is off or muted must not get a
// level with the rest, even if its node is still in the graph.  That the
// levels are heard is pw-saved-levels-after-restart.spec.ts's.

test.skip(!container, 'writes the group files and stand-in PipeWire commands inside the run-web.sh container');
test.afterEach(() => { cleanupPipeWire(); cleanupAsound(); });

const INPUT = `${CONFIG}/pipewire-input-groups.json`;
const path = (id: number, bus: string, target: string) => sinkNode(id, `output.fpp_input_${bus}_${target}`, { 'node.target': target });
// Each node set, with its level.
const levels = () => commandLog('pw-cli').map((l) => l.match(/set-param (\d+) Props .*channelVolumes: \[ ([\d.]+)/)).filter((m) => m)
  .map((m) => `${m![1]}=${m![2]}`);

test('a restart puts levels back on what is on, and none on a muted source, a muted route or a bus that is off', () => {
  standInCommand('pactl', 'exit 0');
  standInCommand('pw-cli', 'exit 0');
  writeFile(`${CONFIG}/pipewire-audio-groups.json`, { groups: [{ id: 1, name: 'Yard' }, { id: 2, name: 'Porch' }] });
  const members = [{ type: 'capture', name: 'Mic', volume: 70 }, { type: 'capture', name: 'Line', volume: 80, mute: true }];
  const bus = (id: number, name: string, enabled: boolean) => ({ id, name, enabled, volume: 50, members,
    // 9 is an output group since deleted.
    outputs: [9, 1, 2], routing: { 1: { volume: 60, mute: false }, 2: { volume: 90, mute: true } } });
  writeFile(INPUT, { inputGroups: [bus(1, 'Off', false), bus(2, 'On', true)] });
  standInPwDump([
    sinkNode(11, 'output.fpp_loopback_ig1_mic'), sinkNode(12, 'output.fpp_loopback_ig1_line'),
    path(13, 'off', 'fpp_group_yard'), path(14, 'off', 'fpp_group_porch'),
    sinkNode(21, 'output.fpp_loopback_ig2_mic'), sinkNode(22, 'output.fpp_loopback_ig2_line'),
    path(23, 'on', 'fpp_group_yard'), path(24, 'on', 'fpp_group_porch'),
  ]);
  callPhp('RestorePipeWireInputGroupVolumes');
  expect(levels()).toEqual(['21=0.7', '23=0.6']);
  const pactl = commandLog('pactl').join('\n');
  expect(pactl).toContain('set-sink-volume fpp_input_on 50%');
  expect(pactl).not.toContain('fpp_input_off');
});

test('with a groups file that does not parse, no level is changed', () => {
  standInCommand('pactl', 'exit 0');
  standInCommand('pw-cli', 'exit 0');
  standInPwDump([sinkNode(21, 'output.fpp_loopback_ig2_mic')]);
  writeFile(INPUT, '{"inputGroups": [');
  callPhp('RestorePipeWireInputGroupVolumes');
  expect([...commandLog('pactl'), ...commandLog('pw-cli')]).toEqual([]);
});
