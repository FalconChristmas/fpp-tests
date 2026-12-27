import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// A cape firmware URL's redirects are followed by the player itself, each hop
// held to the same rule as the URL given (www/upgradeCapeFirmware.php
// capeFirmwareResolveUrl): a public address that bounces to a private one
// would otherwise have the player fetch from its own network and flash that.
// Release downloads do redirect, so one to another public address must work.
//
// The "public" hosts are two IPv6 documentation addresses (2001:db8::/32,
// nobody's), which the rule lets through, put on the player's own loopback
// with a stand-in server; wget is a stand-in that downloads nothing.
// cape-firmware-url-guard.spec.ts has the addresses themselves.

test.skip(!container, 'puts an address on the run-web.sh container');

const WGET = '/usr/bin/wget', CALLS = '/tmp/fpp-tests-redirect-wget';
const STUB = '/tmp/fpp-tests-redirect-stub.py', PID = '/tmp/fpp-tests-redirect.pid';
const HOSTS = ['2001:db8::1', '2001:db8::2'];
const [ONE, TWO] = HOSTS.map((h) => `http://[${h}]`);

// /to?<url> redirects there, /loop?<n> to the next n, and anything else answers.
const SERVER = `
import http.server, socket, urllib.parse
class S(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path, _, q = self.path.partition('?')
        to = {'/to': urllib.parse.unquote(q), '/loop': '${ONE}/loop?%sx' % q}.get(path)
        self.send_response(302 if to else 200)
        if to: self.send_header('Location', to)
        self.send_header('Content-Length', '0'); self.end_headers()
    def log_message(self, *a): pass
import threading
servers = [S((h, 80), H) for h in ${JSON.stringify(HOSTS)}]
open('${PID}.ready', 'w').write('ready')
for s in servers[1:]: threading.Thread(target=s.serve_forever, daemon=True).start()
servers[0].serve_forever()
`;

test.beforeEach(async () => {
  for (const h of HOSTS) inPlayer('ip', 'addr', 'add', `${h}/128`, 'dev', 'lo', 'nodad');
  putFile(STUB, SERVER);
  inPlayer('sh', '-c', `rm -f ${PID}.ready; setsid python3 ${STUB} >/dev/null 2>&1 </dev/null & echo $! > ${PID}`);
  await expect.poll(() => inPlayer('sh', '-c', `cat ${PID}.ready 2>/dev/null || true`)).toBe('ready');
  inPlayer('sh', '-c', `cp -p ${WGET} ${WGET}.fpp-tests && rm -f ${CALLS} &&
    printf '%s\\n' '#!/bin/sh' 'echo "$*" >> ${CALLS}' 'exit 4' > ${WGET} && chmod 755 ${WGET}`);
});
test.afterEach(() => {
  inPlayer('sh', '-c', `kill $(cat ${PID}) 2>/dev/null; [ -e ${WGET}.fpp-tests ] && mv -f ${WGET}.fpp-tests ${WGET}
    rm -f ${STUB} ${PID} ${PID}.ready ${CALLS} /home/fpp/media/tmp/tmp-eeprom.bin
    for h in ${HOSTS.join(' ')}; do ip addr del $h/128 dev lo 2>/dev/null; done; true`);
});

const REFUSED = 'Invalid firmware URL: host must be a public http(s) address';
const via = (host: string, to: string) => `${host}/to?${encodeURIComponent(to)}`;
const upgrade = async (request: APIRequestContext, url: string) =>
  (await request.get('/upgradeCapeFirmware.php?filename=' + encodeURIComponent(url), { timeout: 60_000 })).text();
const fetched = () => inPlayer('sh', '-c', `cat ${CALLS} 2>/dev/null || true`).trim();

test('a redirect to another public address is followed, and that address is what is downloaded', async ({ request }) => {
  const last = `${TWO}/fw.bin`;
  expect(await upgrade(request, via(ONE, last))).not.toContain(REFUSED);
  expect(fetched()).toBe(`--max-redirect=0 -O /home/fpp/media/tmp/tmp-eeprom.bin ${last}`);
});

test('a redirect to an address on the player or its network is refused at any hop, and nothing is downloaded', async ({ request }) => {
  for (const to of ['http://127.0.0.1/api/system/status', 'http://192.168.1.1/fw.bin', 'http://169.254.169.254/latest/', `ftp://[${HOSTS[1]}]/fw.bin`]) {
    expect(await upgrade(request, via(ONE, to)), to).toContain(REFUSED);
    expect(await upgrade(request, via(ONE, via(TWO, to))), `${to}, second hop`).toContain(REFUSED);
  }
  expect(fetched()).toBe('');
});

test('a URL that keeps redirecting is given up on', async ({ request }) => {
  expect(await upgrade(request, `${ONE}/loop?x`)).toContain(REFUSED);
  expect(fetched()).toBe('');
});
