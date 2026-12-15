import { execFileSync } from 'child_process';
import { container, docker, inPlayer, playerAddress } from './container';
import type { Page } from '@playwright/test';
import { writeFile } from './pw-helpers';

// What the proxy specs put around the player: a controller, a host of its own
// on the player's Docker network (a private 172.16/12 address, as a
// controller on a show network has); DHCP leases the player "offered" it; and
// the systemd calls the proxies API makes to reload Apache.

// The controller answers HTTP on port 80 and on 8080 (another service on the
// same device, as shellinabox's 4200 is), each answer naming the port and
// path it got and carrying an X-Powered-By, as a controller's web server
// sends; /api/system/info answers as an FPP does; a WebSocket upgrade on
// either port is accepted and sends one message naming the port and path.
// Beyond those, for the request-fidelity specs: a HEAD answers with the
// method, port and path it got in X-Controller-* headers; a POST (Content-
// Length or chunked) answers "controller:<port>:POST:<path>:len=<bytes>:
// sha256=<hex>:ct=<Content-Type>" for the body it received; GET
// /fpp-tests-redirect answers 302 to http://<Host it was asked for>/x; and
// GET /fpp-tests-gzip answers a gzip body (Content-Encoding: gzip) whose
// bytes' sha256 it names in X-Controller-Sha256.  PUT, DELETE, OPTIONS and
// PATCH answer "controller:<port>:<METHOD>:<path>".
const SERVER = `
import base64, gzip, hashlib, http.server, json, threading
GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
GZIP_TEXT = b'fpp-tests gzip body. ' * 200
def handler(port):
    class H(http.server.BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'
        def do_GET(self):
            if self.headers.get('Upgrade', '').lower() == 'websocket':
                key = self.headers['Sec-WebSocket-Key']
                accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
                self.send_response(101)
                self.send_header('Upgrade', 'websocket')
                self.send_header('Connection', 'Upgrade')
                self.send_header('Sec-WebSocket-Accept', accept)
                self.end_headers()
                msg = f'controller:{port}:{self.path}'.encode()
                self.wfile.write(bytes([0x81, len(msg)]) + msg)
                self.wfile.flush()
                try:
                    self.rfile.read(2)
                except Exception:
                    pass
                self.close_connection = True
                return
            if self.path == '/fpp-tests-redirect':
                self.send_response(302)
                self.send_header('Location', 'http://' + self.headers.get('Host', '') + '/x')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            if self.path == '/fpp-tests-gzip':
                body = gzip.compress(GZIP_TEXT)
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain')
                self.send_header('Content-Encoding', 'gzip')
                self.send_header('Content-Length', str(len(body)))
                self.send_header('X-Controller-Sha256', hashlib.sha256(body).hexdigest())
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == '/api/system/info':
                body, ctype = json.dumps({'HostName': 'fpp-tests-dhcp-host'}).encode(), 'application/json'
            else:
                body, ctype = f'controller:{port}:{self.path}'.encode(), 'text/plain'
            self.send_response(200)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Powered-By', 'fpp-tests-controller')
            self.end_headers()
            self.wfile.write(body)
        def do_HEAD(self):
            body = f'controller:{port}:{self.path}'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Controller-Method', 'HEAD')
            self.send_header('X-Controller-Port', str(port))
            self.send_header('X-Controller-Path', self.path)
            self.end_headers()
        def do_POST(self):
            digest, size = hashlib.sha256(), 0
            if 'chunked' in self.headers.get('Transfer-Encoding', '').lower():
                while True:
                    n = int(self.rfile.readline().split(b';')[0].strip() or b'0', 16)
                    if n == 0:
                        while self.rfile.readline().strip():
                            pass
                        break
                    left = n
                    while left:
                        data = self.rfile.read(min(left, 1 << 20))
                        digest.update(data)
                        size += len(data)
                        left -= len(data)
                    self.rfile.readline()
            else:
                left = int(self.headers.get('Content-Length', '0'))
                while left:
                    data = self.rfile.read(min(left, 1 << 20))
                    if not data:
                        break
                    digest.update(data)
                    size += len(data)
                    left -= len(data)
            body = f'controller:{port}:POST:{self.path}:len={size}:sha256={digest.hexdigest()}:ct={self.headers.get("Content-Type", "")}'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def other(self):
            left = int(self.headers.get('Content-Length', '0') or 0)
            if left:
                self.rfile.read(left)
            body = f'controller:{port}:{self.command}:{self.path}'.encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/plain')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        do_PUT = do_DELETE = do_OPTIONS = do_PATCH = other
        def log_message(self, *a):
            pass
    return H
for port in (80, 8080):
    s = http.server.ThreadingHTTPServer(('0.0.0.0', port), handler(port))
    threading.Thread(target=s.serve_forever, daemon=True).start()
threading.Event().wait()
`;

let name = '';

// Starts the controller; its address.
export function startController(): string {
  const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
  name = `fpp-tests-proxy-controller-${process.pid}`;
  try {
    docker('rm', '-f', name);
  } catch {
    // none left over
  }
  docker('run', '-d', '--rm', '--network', playerAddress().network, '--name', name, image, 'python3', '-c', SERVER);
  return docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name).trim();
}

export function stopController() {
  if (name) docker('rm', '-f', name);
}

// Another controller, in another private range ('10' or '192.168'): on a
// Docker network of its own that the player is joined to, so the player
// reaches it as a show network's controller.  Its address, and how to take it
// all away again.  A network a run that is no longer alive left behind (it
// was killed before its afterAll) is swept away first.  The subnet is picked
// from the pid, skipping any this host already routes (Docker only checks
// its own networks), and the next is tried if another run has it.
const PROXY_NET = 'fpp-tests-proxy-';

function sweepDeadProxyNetworks() {
  const nets = docker('network', 'ls', '--filter', `name=${PROXY_NET}`, '--format', '{{.Name}}').split('\n').filter(Boolean);
  for (const net of nets) {
    const pid = Number(net.match(/-(\d+)$/)?.[1]);
    // Dead only when there is no such process: EPERM is a live run by
    // another user (root and daryl share the Docker daemon).
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (e: any) {
      alive = e?.code !== 'ESRCH';
    }
    if (!pid || alive) continue;
    try {
      docker('rm', '-f', `fpp-tests-proxy-controller-${net.slice(PROXY_NET.length)}`);
    } catch {
      // already gone
    }
    let attached: string[];
    try {
      attached = docker('network', 'inspect', '-f', '{{range .Containers}}{{.Name}} {{end}}', net).trim().split(/\s+/).filter(Boolean);
    } catch {
      continue; // another run swept it first
    }
    for (const c of attached) {
      try {
        docker('network', 'disconnect', '-f', net, c);
      } catch {
        // already gone
      }
    }
    try {
      docker('network', 'rm', net);
    } catch {
      // in use after all: leave it
    }
  }
}

function hostRoutes(): string {
  try {
    return execFileSync('ip', ['-4', 'route'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return ''; // no ip(8) (macOS): Docker's own check only
  }
}

export function startControllerIn(range: '10' | '192.168'): { ip: string; stop: () => void } {
  const image = docker('inspect', '-f', '{{.Config.Image}}', container).trim();
  const net = `${PROXY_NET}${range}-${process.pid}`;
  const cname = `fpp-tests-proxy-controller-${range}-${process.pid}`;
  const stop = () => {
    for (const args of [['rm', '-f', cname], ['network', 'disconnect', '-f', net, container], ['network', 'rm', net]]) {
      try {
        docker(...args);
      } catch {
        // already gone
      }
    }
  };
  sweepDeadProxyNetworks();
  stop();
  const routes = hostRoutes();
  for (let i = 0; ; i++) {
    const n = (process.pid + i) % 32;
    // Blocks a home or show LAN is unlikely to use.
    const prefix = range === '10' ? `10.231.${n}` : `192.168.${223 + n}`;
    if (i < 32 && routes.includes(`${prefix}.`)) continue;
    try {
      docker('network', 'create', '--subnet', `${prefix}.0/24`, net);
      break;
    } catch (e) {
      if (i >= 40) throw e;
    }
  }
  docker('network', 'connect', net, container);
  docker('run', '-d', '--rm', '--network', net, '--name', cname, image, 'python3', '-c', SERVER);
  const ip = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', cname).trim();
  return { ip, stop };
}

export const MEDIA = '/home/fpp/media';
export const PROXY_CONF = `${MEDIA}/config/proxy-config.conf`;

// DHCP leases this player offered, as networkctl lists them for the
// player's eth0 (getDHCPLeases() in www/api/controllers/proxies.php reads
// "Offered DHCP leases:" from `networkctl status <iface>`).  The real
// networkctl is moved aside; any other call goes to it.
const NETWORKCTL = '/usr/bin/networkctl';
export function offerLeases(ips: string[]) {
  const lines = ips.map((ip, i) => `${i ? '                       ' : '    Offered DHCP leases: '}${ip} (to 02:42:ac:00:00:0${i + 1})`);
  inPlayer('sh', '-c', `[ -e ${NETWORKCTL}.fpp-tests-real ] || mv ${NETWORKCTL} ${NETWORKCTL}.fpp-tests-real`);
  writeFile(NETWORKCTL, `#!/bin/sh
# fpp-tests stand-in: leases offered on eth0
case "$*" in
  *status\\ eth0)
    echo "* 2: eth0"
    echo "             Link File: n/a"
    echo "          Network File: /etc/systemd/network/10-eth0.network"
${lines.map((l) => `    echo '${l}'`).join('\n')}
    echo "              Activation Policy: up"
    ;;
  *) exec ${NETWORKCTL}.fpp-tests-real "$@" ;;
esac
`);
  inPlayer('chmod', '755', NETWORKCTL);
}

export function noLeases() {
  inPlayer('sh', '-c', `[ -e ${NETWORKCTL}.fpp-tests-real ] && mv -f ${NETWORKCTL}.fpp-tests-real ${NETWORKCTL} || true`);
}

// The player has no systemd: gracefullyReloadApacheConf (scripts/common)
// asks `systemctl is-active apache2` and then `systemctl reload apache2`
// (fppinit's setupNetwork: reload-or-restart).
// This stand-in answers those two the way systemd would with Apache running,
// doing the reload with apache2ctl graceful, and hands every other call to
// the real systemctl.
const SYSTEMCTL = '/usr/bin/systemctl';
export function apacheSystemctl() {
  inPlayer('sh', '-c', `[ -e ${SYSTEMCTL}.fpp-tests-real ] || cp -a ${SYSTEMCTL} ${SYSTEMCTL}.fpp-tests-real`);
  writeFile(SYSTEMCTL, `#!/bin/sh
# fpp-tests stand-in: Apache is running and reloads
case "$*" in
  "is-active --quiet apache2") exit 0 ;;
  "is-active apache2") echo active ;;
  "reload apache2"|"reload-or-restart apache2") exec apache2ctl graceful ;;
  *) exec ${SYSTEMCTL}.fpp-tests-real "$@" ;;
esac
`);
  inPlayer('chmod', '755', SYSTEMCTL);
}

export function realSystemctl() {
  inPlayer('sh', '-c', `[ -e ${SYSTEMCTL}.fpp-tests-real ] && mv -f ${SYSTEMCTL}.fpp-tests-real ${SYSTEMCTL} || true`);
}

// No proxies configured, and Apache running without them.
export function clearProxies() {
  inPlayer('sh', '-c', `rm -f ${PROXY_CONF} ${MEDIA}/config/proxies ${MEDIA}/config/proxies-safetodelete && apache2ctl graceful`);
}

// Open the Proxies page with its scripts loaded. Chrome here runs beside the
// controller container, whose network coming up or going can make it drop
// requests in flight (net::ERR_NETWORK_CHANGED): the page then "loads" without
// fpp.js, and its buttons do nothing. Load it again until the page has them.
export async function openProxies(page: Page) {
  for (let attempt = 0; ; attempt++) {
    await page.goto('/proxies.php');
    const ready = await page.evaluate(
      () => typeof (window as any).SetProxies === 'function' && typeof (window as any).SetupSelectableTableRow === 'function',
    );
    if (ready) return;
    if (attempt >= 3) throw new Error('the Proxies page loaded without its scripts four times');
  }
}
