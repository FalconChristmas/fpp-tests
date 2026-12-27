import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { CONFIG, cleanupPipeWire, writeFile } from './pw-helpers';
import { usesPipewireConfig } from './pw-config-files';
import { php } from './privacy-helpers';
import { callPhp, cleanupAsound } from './fake-asound';

// Lists the PipeWire pages are filled from (www/api/controllers/pipewire.php)
// when what they come from is damaged or half made: an empty list the page can
// draw, never null or an error page.  Audio groups are in
// pw-corrupt-config-levels.spec.ts.

test.skip(!container, 'writes configs inside the run-web.sh container');
const FILES = ['pipewire-video-groups.json', 'pipewire-video-input-sources.json', 'pipewire-video-consumers.json', 'pipewire-audio-groups.json', 'pipewire-input-groups.json'];
usesPipewireConfig(...FILES);
test.afterEach(() => { cleanupPipeWire(); cleanupAsound(); });

test('video outputs and inputs whose file does not parse are empty lists', async ({ request }) => {
  for (const f of FILES) writeFile(`${CONFIG}/${f}`, '{"cut off": [');
  const get = async (path: string) => { const r = await request.get(`/api/pipewire/${path}`); expect(r.ok(), path).toBe(true); return r.json(); };
  expect(await get('video/groups')).toEqual({ videoOutputGroups: [] });
  expect(await get('video/input-sources')).toEqual({ videoInputSources: [] });
  const graph = await get('graph');
  expect(Array.isArray(graph.nodes), JSON.stringify(graph).slice(0, 200)).toBe(true);
});

test('changing an AES67 sender rebuilds nothing when there are no groups to rebuild', () => {
  for (const data of [{ groups: [] }, '{"cut off": [']) {
    writeFile(`${CONFIG}/pipewire-audio-groups.json`, data);
    expect(callPhp('RebuildAudioGraphForSenderChange'), JSON.stringify(data)).toBe(false);
  }
  for (const data of [{ inputGroups: [] }, '{"cut off": [']) {
    writeFile(`${CONFIG}/pipewire-input-groups.json`, data);
    expect(callPhp('InputGroupsConfigChanged', []), JSON.stringify(data)).toBe(false);
  }
});

test('an overlay model with no name is not offered for video, and none are when fppd does not answer', () => {
  const PORT = 18123, D = '/tmp/fpp-tests-overlays';
  const models = (answer: string | null) => {
    inPlayer('mkdir', '-p', D);
    if (answer !== null) writeFile(`${D}/a.php`, `<?php echo ${JSON.stringify(answer).replace(/\$/g, '\\$')};`);
    if (answer !== null) {
      inPlayer('sh', '-c', `setsid php -S 127.0.0.1:${PORT} ${D}/a.php > /dev/null 2>&1 < /dev/null & echo $! > ${D}/pid
        for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:${PORT}/ && exit 0; sleep 0.1; done; exit 1`);
    }
    try {
      return JSON.parse(php(`chdir('/opt/fpp/www/api');
require_once '/opt/fpp/www/api/controllers/pipewire.php';
$settings['HTTPPort'] = ${PORT};
echo "\\n", json_encode(array_column(GetVideoOverlayModels(), 'name'));`).trim().split('\n').pop()!);
    } finally {
      inPlayer('sh', '-c', `[ ! -e ${D}/pid ] || kill $(cat ${D}/pid); rm -rf ${D}`);
    }
  };
  expect(models(JSON.stringify([{ Name: 'Matrix', Width: 32, Height: 16 }, { Name: '' }, 'odd', { Width: 5 }]))).toEqual(['Matrix']);
  expect(models('down for a moment')).toEqual([]);
  expect(models(null)).toEqual([]);
});
