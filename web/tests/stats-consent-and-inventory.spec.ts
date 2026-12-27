import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, Sink, keepingFile, php, writeFile } from './privacy-helpers';

// What the usage statistics do without consent, and what they count: files,
// plugins, schedule entries, output processors, and which kinds of address
// each network has (www/api/controllers/stats.php).  The collectors run in
// the player with $settings changed for that one run: changing statsPublish
// in the player's own file would start fppd's upload to the real server.

test.skip(!container, 'runs PHP inside the run-web.sh container');

const P = 'fpp-tests-inv';
const stats = (code: string) => JSON.parse(php(`require_once '/opt/fpp/www/api/controllers/stats.php';
${code}`).trim().split('\n').pop()!);

test.afterEach(() => inPlayer('sh', '-c', `rm -rf ${MEDIA}/plugins/${P}* ${MEDIA}/*/${P}*`));

test('nothing is uploaded unless statistics are switched on, even when forced', () => {
  const sink = Sink.start(18119);
  try {
    // The page's own POST with force=1: what a cross-site form could send.
    const publish = (consent: string) => stats(`function json($d) { return json_encode($d); }
$settings['statsPublishUrl'] = '${sink.url}'; $_GET['force'] = 1;
${consent}
echo "\\n", str_replace("\\n", '', stats_publish_stats_file());`);
    for (const consent of ["unset($settings['statsPublish']);", "$settings['statsPublish'] = 'Disabled';", "$settings['statsPublish'] = 'Banner';", "$settings['statsPublish'] = '1';"]) {
      expect(publish(consent), consent).toEqual({ status: 'disabled' });
    }
    expect(sink.requests()).toEqual([]);
  } finally {
    sink.stop();
  }
});

test('the gathered statistics are made again once they are over two hours old', async ({ request }) => {
  const FILE = stats("echo json_encode(stats_get_filename());") as string;
  await keepingFile(FILE, async () => {
    const seed = (age: string) => inPlayer('sh', '-c', `echo '{"uuid": "fpp-tests-old"}' > ${FILE} && touch -d '${age}' ${FILE}`);
    seed('1 hour ago');
    expect((await (await request.get('/api/statistics/usage')).json()).uuid).toBe('fpp-tests-old');
    seed('3 hours ago');
    const fresh = await (await request.get('/api/statistics/usage')).json();
    expect(fresh.uuid).not.toBe('fpp-tests-old');
    expect(fresh.systemInfo).toBeDefined();
  });
});

test('files are counted with their sizes, and a plugin by the commit it is at', () => {
  const before = stats('echo json_encode(stats_getFiles());');
  inPlayer('sh', '-c', `printf 12345 > ${MEDIA}/music/${P}-a.mp3; printf 123 > ${MEDIA}/music/${P}-b.mp3
    mkdir -p ${MEDIA}/plugins/${P} && cd ${MEDIA}/plugins/${P} && echo '{"name": "x"}' > pluginInfo.json && git init -q . &&
    git -c user.name=x -c user.email=x@example.com commit -q --allow-empty -m one`);
  const after = stats('echo json_encode(stats_getFiles());');
  expect(after.music).toEqual({ cnt: before.music.cnt + 2, bytes: before.music.bytes + 8 });
  expect(after.videos).toEqual(before.videos);
  const head = inPlayer('git', '-c', 'safe.directory=*', '-C', `${MEDIA}/plugins/${P}`, 'rev-parse', 'HEAD').trim();
  const plugin = stats('echo json_encode(stats_getPlugins());')[P];
  expect(plugin.hash).toBe(head);
  expect(new Date(plugin.commitDate).getFullYear()).toBe(new Date().getFullYear());
});

// The collectors ask the player's own API.  Here that is a stand-in (the
// HTTPPort setting, for that one run), so each answer is what the test says.
const PORT = 18121, DIR = `/tmp/${P}-api`;
function collect(answers: Record<string, unknown>, code: string) {
  inPlayer('mkdir', '-p', DIR);
  writeFile(`${DIR}/a.json`, JSON.stringify(answers));
  writeFile(`${DIR}/a.php`, `<?php
$a = json_decode(file_get_contents('${DIR}/a.json'), true);
if (!array_key_exists($_SERVER['REQUEST_URI'], $a)) { http_response_code(404); exit; }
echo json_encode($a[$_SERVER['REQUEST_URI']]);`);
  inPlayer('sh', '-c', `setsid php -S 127.0.0.1:${PORT} ${DIR}/a.php >/dev/null 2>&1 </dev/null & echo $! > ${DIR}/pid
    for i in $(seq 50); do curl -s -o /dev/null http://127.0.0.1:${PORT}/ && exit 0; sleep 0.1; done; exit 1`);
  try {
    return stats(`$settings['HTTPPort'] = ${PORT};
echo "\\n", json_encode(${code});`);
  } finally {
    inPlayer('sh', '-c', `kill $(cat ${DIR}/pid); rm -rf ${DIR}`);
  }
}

test('schedule entries and output processors are counted by type, switched on or not', () => {
  const got = collect({
    '/api/fppd/schedule': { schedule: { enabled: 1, entries: [
      { type: 'playlist', enabled: 1 }, { type: 'playlist', enabled: 1 }, { type: 'playlist', enabled: 0 }, { type: 'command', enabled: 0 }] } },
    '/api/channel/output/processors': { outputProcessors: [
      { type: 'Brightness', active: 1 }, { type: 'Brightness', active: 0 }, { type: 'Remap', active: 0 }] },
  }, 'array(stats_getSchedule(), stats_getOutputProcessors())');
  expect(got).toEqual([
    { enabled: 1, types: { playlist: 2, command: 0 } },
    { Brightness: { activeCnt: 1, totalCnt: 2 }, Remap: { activeCnt: 0, totalCnt: 1 } },
  ]);
});

test('each network says which kinds of address it has, and never the address', () => {
  const v4 = { family: 'inet', scope: 'global', local: '192.0.2.10' };
  const link = { family: 'inet6', scope: 'link', local: 'fe80::1' };
  const ula = { family: 'inet6', scope: 'global', local: 'fd12:3456::1' };
  const global = { family: 'inet6', scope: 'global', local: '2001:db8::1' };
  const nets = (list: [string, object[]][]) => ({ '/api/network/wifi/strength': [],
    '/api/network/interface': list.map(([ifname, addr_info]) => ({ ifname, operstate: 'UP', addr_info })) });
  const got = collect(nets([['four', [v4]], ['link', [link, v4]], ['ula', [ula, link]], ['both', [global, ula]], ['six', [ula, global]]]), 'stats_network()');
  const says = Object.fromEntries(Object.entries<any>(got.interfaces).map(([n, i]) => [n, [i.ipv4, i.ipv6]]));
  expect(says).toEqual({ four: [true, 'none'], link: [true, 'linklocal'], ula: [false, 'ula'], both: [false, 'global'], six: [false, 'global'] });
  expect(JSON.stringify(got)).not.toMatch(/192\.0\.2|2001:db8|fd12|fe80/);
  // A link-local address is on every interface: it does not make a network dual stack.
  expect(collect(nets([['link', [link, v4]]]), 'stats_network()').stack).not.toBe(collect(nets([['x', [global, v4]]]), 'stats_network()').stack);
});

test('MultiSync peers without a uuid stay apart, and a list fppd does not give is no peers', () => {
  const peers = (systems: unknown) => collect({ '/api/fppd/multiSyncSystems': systems }, 'stats_multiSyncPeerLookup()');
  expect(peers({ systems: [
    { type: 'FPP', address: '192.0.2.21', uuid: '' }, { type: 'FPP', address: '192.0.2.22' }, { address: '192.0.2.23' },
  ] })).toEqual({ '192.0.2.21': { type: 'FPP', id: 'addr:192.0.2.21' }, '192.0.2.22': { type: 'FPP', id: 'addr:192.0.2.22' } });
  expect(peers({ nothing: 1 })).toEqual([]);
  expect(collect({}, 'stats_multiSyncPeerLookup()')).toEqual([]);
});
