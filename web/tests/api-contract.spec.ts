import fs from 'fs';
import path from 'path';
import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// The shape of every read-only GET the API documents: its status, its content
// type and, for JSON, the keys and value types it answers with.  Plugins,
// xLights, Home Assistant and scripts read these, so a key that disappears or
// changes type breaks one of them even though FPP's own pages keep working.
// It is also the check a route has to pass when its code moves, from PHP into
// fppd or a new front end: the same shape before and after.
//
// The recorded shapes are in api-contract.json.  A key or route that is ADDED
// passes (that breaks no caller); one that is removed, or whose type changes,
// fails.  When a change is meant, re-record:
//
//   FPP_TESTS_RECORD_CONTRACT=1 ./run-web.sh tests/api-contract.spec.ts
//
// and commit the new api-contract.json with the change.
//
// Recorded on run-web.sh's player (Docker, no hardware); a device answers
// more keys (cape, network, audio), which passes, but its routes are not the
// ones recorded, so the test runs on that player only.

const CONTRACT = path.join(__dirname, 'api-contract.json');
const RECORD = process.env.FPP_TESTS_RECORD_CONTRACT === '1';

// GETs the spec lists that are left out, and why.  A GET that acts is never
// called: its spec entry is marked deprecated (and is skipped for that), or it
// is named here.
const SKIP: Record<string, string> = {
  '/api/fppd/ports/stop': 'acts: stops the outputs',
  '/api/fppd/ports/pixelCount': 'acts: starts a test pattern',
  '/api/sequence/current/step': 'acts: steps the paused sequence',
  '/api/remoteAction': 'acts: sends a command to another player',
  '/api/videoinput/preview': 'acts: starts a capture',
  '/api/configfile/**': 'a pattern, not a path',
  '/api/fppd/audio/outputs': 'macOS and Windows only (FPP 11)',
  '/api/fppd/condition/preview': 'needs query parameters',
  '/api/fppd/schedule/range': 'needs query parameters',
  '/api/geoip': 'asks a server on the internet',
  '/api/git/originLog': 'asks GitHub',
  '/api/git/forkBranches': 'asks GitHub',
  '/api/git/pullRequests': 'asks GitHub',
  '/api/git/releases/sizes': 'asks GitHub',
  '/api/plugin/githubStats': 'asks GitHub',
  '/api/plugin/popularity': 'asks a server on the internet',
  '/api/cape/eeprom/vendors': 'downloads the vendors\' lists',
  '/api/system/packages': 'lists every OS package: slow, and the image\'s own',
};

// Objects whose keys are data (setting names, file names, interface names),
// not fields: their keys are not recorded, only the type of their values.
// Each entry is a path into the response: "" for the response itself, "a.b"
// for a key's value, and "[]" after a path for every element of an array.
const MAPS: Record<string, string[]> = {
  '/api/settings': ['settingGroups', 'settings', 'settings.*.options', 'settings.*.children'],
  '/api/events': [''],
  '/api/remotes': [''],
  '/api/files/Sequences/fps': [''],
  '/api/statistics/usage': ['multisyncShape.addressesPerDevice', 'multisyncShape.stacks', 'network.interfaces',
    'schedule.types', 'sequenceShape.channelCountBuckets', 'sequenceShape.compression', 'sequenceShape.fseqVersion',
    'sequenceShape.playlistLengthBuckets', 'sequenceShape.stepTime', 'settings'],
};

// Keys that may be missing, though recorded, because whether they are there
// is the host's and not FPP's: the interface lists are iproute2's `ip -j`
// output, which leaves out txqlen when it is 0 and link unless the link's
// peer is elsewhere.  Docker Desktop's veth has both; a GitHub runner's
// (kernel 7.0) has neither.  Paths as in MAPS, from the response.
const OPTIONAL: Record<string, string[]> = {
  '/api/network/interface': ['[].link', '[].txqlen'],
  '/api/system/status': ['.interfaces[].link', '.interfaces[].txqlen'],
};

// A JSON shape: a type name ("string", "number", "boolean", "null", "any"),
// "a|b" for a value seen as either, [elementShape] for an array ([] when only
// ever seen empty), {key: shape} for an object, and {"*": shape} for an object
// whose keys are data.
type Shape = string | Shape[] | { [k: string]: Shape };

function shapeOf(v: unknown, mapPaths: string[], at = ''): Shape {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    let el: Shape | undefined;
    for (const e of v) {
      const s = shapeOf(e, mapPaths, `${at}[]`);
      el = el === undefined ? s : merge(el, s);
    }
    return el === undefined ? [] : [el];
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (mapPaths.includes(at)) {
      let el: Shape | undefined;
      for (const k of Object.keys(o)) {
        const s = shapeOf(o[k], mapPaths, `${at}.*`);
        el = el === undefined ? s : merge(el, s);
      }
      return { '*': el ?? 'any' };
    }
    const out: Record<string, Shape> = {};
    for (const k of Object.keys(o).sort()) out[k] = shapeOf(o[k], mapPaths, at ? `${at}.${k}` : k);
    return out;
  }
  return typeof v;
}

function kind(s: Shape): 'scalar' | 'array' | 'object' {
  return typeof s === 'string' ? 'scalar' : Array.isArray(s) ? 'array' : 'object';
}

// Two shapes seen for the same value (two elements of one array, or two
// recordings): what either of them may be.
function merge(a: Shape, b: Shape): Shape {
  // null and an empty array pass any check (see breaks()), so they add
  // nothing to a type.
  if (a === 'null' || isEmpty(a)) return b;
  if (b === 'null' || isEmpty(b)) return a;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a === 'any' || b === 'any') return 'any';
    return [...new Set([...a.split('|'), ...b.split('|')])].sort().join('|');
  }
  if (kind(a) !== kind(b)) return 'any';
  if (Array.isArray(a) && Array.isArray(b)) {
    if (!a.length) return b;
    if (!b.length) return a;
    return [merge(a[0], b[0])];
  }
  const oa = a as Record<string, Shape>, ob = b as Record<string, Shape>;
  if ('*' in oa !== '*' in ob) return 'any';
  const out: Record<string, Shape> = {};
  for (const k of [...new Set([...Object.keys(oa), ...Object.keys(ob)])].sort()) {
    out[k] = k in oa && k in ob ? merge(oa[k], ob[k]) : (oa[k] ?? ob[k]);
  }
  return out;
}

// An array seen only empty.  PHP sends an empty map as [] too, so it may
// stand for an object as well.
function isEmpty(s: Shape): boolean {
  return Array.isArray(s) && !s.length;
}

// Where what a route answers now no longer satisfies what it answered when
// recorded.  A value that is null now, or an empty array now (PHP's empty map
// as well as an empty list), says nothing about its type, so passes; that is
// the state of this player, not the contract.
function breaks(want: Shape, got: Shape, at: string, out: string[], optional: string[] = []) {
  if (want === 'any' || got === 'null' || want === 'null' || isEmpty(got) || isEmpty(want)) return;
  if (typeof want === 'string') {
    if (typeof got !== 'string') return void out.push(`${at}: was ${want}, now ${kind(got)}`);
    const allowed = want.split('|');
    const bad = got.split('|').filter((t) => t !== 'null' && !allowed.includes(t));
    if (bad.length) out.push(`${at}: was ${want}, now ${got}`);
    return;
  }
  if (kind(want) !== kind(got)) return void out.push(`${at}: was ${kind(want)}, now ${typeof got === 'string' ? got : kind(got)}`);
  if (Array.isArray(want)) {
    const g = got as Shape[];
    if (want.length && g.length) breaks(want[0], g[0], `${at}[]`, out, optional);
    return;
  }
  const w = want as Record<string, Shape>, g = got as Record<string, Shape>;
  if ('*' in w) {
    if ('*' in g) breaks(w['*'], g['*'], `${at}.*`, out, optional);
    else out.push(`${at}: was a map, now an object`);
    return;
  }
  for (const k of Object.keys(w)) {
    if (!(k in g)) {
      if (!optional.includes(`${at}.${k}`)) out.push(`${at}.${k}: missing`);
    } else breaks(w[k], g[k], `${at}.${k}`, out, optional);
  }
}

type Entry = { status: number; type: string; json?: Shape };

async function observe(request: any, route: string): Promise<Entry> {
  const r = await request.get(route, { timeout: 30_000, maxRedirects: 0 });
  const type = (r.headers()['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const e: Entry = { status: r.status(), type };
  // Some routes send JSON under another type (/api/settings as text/html);
  // their shape counts too.
  const body = await r.text();
  try {
    e.json = shapeOf(JSON.parse(body), MAPS[route] ?? []);
  } catch {
    if (type === 'application/json') e.json = 'invalid';
  }
  return e;
}

// So the lists have an element to record: one of each thing a show is made
// of, all named fpp-tests-contract, removed again afterwards.
const NAME = 'fpp-tests-contract';
const MEDIA = '/home/fpp/media';
// A valid FSEQ v2 file: 3 channels, 2 frames of 25 ms, uncompressed.
const FSEQ = 'UFNFUSAAAAIgAAMAAAACAAAAGQAAAAAAAAAAAAAAAAABAgMEBQY=';
const FILES = [`sequences/${NAME}.fseq`, `music/${NAME}.mp3`, `scripts/${NAME}.sh`, `effects/${NAME}.eseq`];

async function seed(request: any): Promise<() => Promise<void>> {
  inPlayer('sh', '-c', `cd ${MEDIA} && echo ${FSEQ} | base64 -d > sequences/${NAME}.fseq` +
    ` && printf 'ID3' > music/${NAME}.mp3 && printf '#!/bin/sh\\n' > scripts/${NAME}.sh` +
    ` && printf 'ESEQ' > effects/${NAME}.eseq`);
  const schedule = await (await request.get('/api/schedule')).json();
  const playlist = {
    name: NAME, desc: 'fpp-tests contract', repeat: 0, loopCount: 0, leadIn: [], leadOut: [],
    mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 1 }],
  };
  expect((await request.post(`/api/playlist/${NAME}`, { data: playlist })).ok(), 'saving the playlist').toBe(true);
  // In 2099, so it never starts while the routes are read.
  const entry = {
    enabled: 1, day: 7, playlist: NAME, startTime: '20:00:00', endTime: '21:00:00',
    startDate: '2099-01-01', endDate: '2099-12-31', repeat: 0, stopType: 0,
  };
  expect((await request.post('/api/schedule', { data: [...schedule, entry] })).ok(), 'saving the schedule').toBe(true);
  await request.post('/api/schedule/reload');
  return async () => {
    await request.post('/api/schedule', { data: schedule });
    await request.post('/api/schedule/reload');
    await request.delete(`/api/playlist/${NAME}`);
    inPlayer('sh', '-c', `cd ${MEDIA} && rm -f ${FILES.join(' ')}`);
  };
}

test.skip(!container, 'recorded on run-web.sh\'s player');

// The GETs the spec lists that can be called here: none that acts, none with
// a path parameter, none named in SKIP.
async function documentedGets(request: any): Promise<string[]> {
  const spec = await (await request.get('/api/openapi.json')).json();
  const routes = Object.keys(spec.paths)
    .filter((p) => spec.paths[p].get && !spec.paths[p].get.deprecated && !p.includes('{') && !(p in SKIP))
    .sort();
  expect(routes.length, 'GET routes in /api/openapi.json').toBeGreaterThan(50);
  return routes;
}

test('a route that answers JSON says it is JSON', async ({ request }) => {
  // Regression: 51ab682e4.  /api/settings sent settings.json as
  // text/html, and so did the package lookup and the boot-delay skip: each
  // returned a JSON string to the router, which types a plain string as a
  // page.  A client that goes by the type (fetch().json() does not, jQuery
  // and most HTTP libraries do) got text, not data.
  const calls: [string, string][] = (await documentedGets(request)).map((r) => ['GET', r]);
  calls.push(['GET', '/api/system/packages/info/fpp-tests-no-such-package'], ['GET', '/api/system/packages/info/bash']);
  // With no boot delay running this only answers that there is none.
  inPlayer('rm', '-f', '/home/fpp/media/tmp/boot_delay', '/home/fpp/media/tmp/boot_delay_skip');
  calls.push(['POST', '/api/system/fppd/skipBootDelay']);
  const wrong: string[] = [];
  for (const [method, route] of calls) {
    const r = await request.fetch(route, { method, timeout: 30_000, maxRedirects: 0 });
    const body = (await r.text()).trim();
    // A JSON object or array: a bare word or number is as likely plain text.
    if (!/^[[{]/.test(body)) continue;
    try {
      JSON.parse(body);
    } catch {
      continue;
    }
    const type = (r.headers()['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') wrong.push(`${method} ${route}: ${type || '(none)'}`);
  }
  expect(wrong, 'JSON answers sent as another type').toEqual([]);
});

test('every documented GET still answers the shape it was recorded with', async ({ request }) => {
  test.setTimeout(10 * 60_000);
  const routes = await documentedGets(request);

  const recorded: Record<string, Entry> = fs.existsSync(CONTRACT) ? JSON.parse(fs.readFileSync(CONTRACT, 'utf8')) : {};
  const now: Record<string, Entry> = {};
  const unseed = await seed(request);
  try {
    for (const route of routes) now[route] = await observe(request, route);
  } finally {
    await unseed();
  }

  if (RECORD) {
    // Merged with what was recorded, so a key this player's state happens to
    // leave out (an empty list, a null) keeps the type it was seen with.
    const out: Record<string, Entry> = {};
    for (const route of routes) {
      const was = recorded[route], is = now[route];
      out[route] = was && was.status === is.status && was.type === is.type && was.json !== undefined && is.json !== undefined
        ? { ...is, json: merge(was.json, is.json) }
        : is;
    }
    fs.writeFileSync(CONTRACT, JSON.stringify(out, null, 1) + '\n');
    return;
  }

  const problems: string[] = [];
  const unrecorded = routes.filter((r) => !(r in recorded));
  if (unrecorded.length) problems.push(`not recorded (record them): ${unrecorded.join(', ')}`);
  for (const route of Object.keys(recorded)) {
    if (!routes.includes(route)) {
      problems.push(`${route}: recorded, but the spec no longer lists it (or it is now skipped)`);
      continue;
    }
    const want = recorded[route], got = now[route];
    if (want.status !== got.status) problems.push(`${route}: status was ${want.status}, now ${got.status}`);
    if (want.type !== got.type) problems.push(`${route}: content type was ${want.type}, now ${got.type}`);
    if (want.json !== undefined && got.json !== undefined) {
      const out: string[] = [];
      breaks(want.json, got.json, '', out, OPTIONAL[route]);
      for (const o of out) problems.push(`${route} ${o || '(body)'}`);
    }
  }
  expect(problems, 'API answers that no longer match api-contract.json').toEqual([]);
});
