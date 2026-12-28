import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, docker, inPlayer } from './container';
import { MEDIA, putFile } from './settings-file';

// The File Manager's lists take each song's and video's length, and each
// sequence's frame rate, from a cache in the config directory.
//
// Regression: de54d11a0 (fpp#3360).  The whole cache was read and decoded
// again for every file in the list, so eight times the files took about fifty
// times as long: 4000 songs with known lengths took more than four seconds on
// a desktop PC.

test.skip(!container, 'seeds files and caches inside the run-web.sh container');

const LISTS = {
  songs: { dir: 'music', ext: 'mp3', cache: 'media_durations.cache', field: 'duration', url: '/api/files/music' },
  videos: { dir: 'videos', ext: 'mp4', cache: 'media_durations.cache', field: 'duration', url: '/api/files/videos' },
  sequences: { dir: 'sequences', ext: 'fseq', cache: 'sequence_fps.cache', field: 'fps', url: '/api/files/Sequences/fps' },
} as const;
type List = (typeof LISTS)[keyof typeof LISTS];

// n files of eight bytes, and a cache that holds a value for each of them.
const make = (l: List, n: number, value: number) => inPlayer('python3', '-c', `
import json
names = ['fpp-tests-%04d.${l.ext}' % i for i in range(${n})]
for n in names:
    open('${MEDIA}/${l.dir}/' + n, 'w').write('12345678')
json.dump({n: {'filesize': 8, '${l.field}': ${value}} for n in names}, open('${MEDIA}/config/${l.cache}', 'w'), indent=4)
`);
const clean = (l: List) => inPlayer('sh', '-c', `find ${MEDIA}/${l.dir} -name 'fpp-tests-*' -delete; rm -f ${MEDIA}/config/${l.cache}`);

// What the list says of each of the test's files.
async function listed(request: APIRequestContext, l: List): Promise<Record<string, unknown>> {
  const r = await request.get(l.url, { timeout: 120_000 });
  expect(r.status()).toBe(200);
  const body = await r.json();
  const all: [string, unknown][] = l.field === 'fps' ? Object.entries(body) : body.files.map((f: any) => [f.name, f.playtimeSeconds]);
  return Object.fromEntries(all.filter(([name]) => name.startsWith('fpp-tests-')));
}

for (const [what, list, value, shown] of [
  ['songs', LISTS.songs, 200, '03m:20s'],
  ['sequences', LISTS.sequences, 40, 40],
] as const) {
  test(`eight times the ${what} take no more than about eight times as long to list`, async ({ request }) => {
    test.setTimeout(200_000);
    const time = async (n: number) => {
      make(list, n, value);
      const t0 = performance.now();
      const got = await listed(request, list);
      const ms = performance.now() - t0;
      expect(Object.keys(got)).toHaveLength(n);
      expect(new Set(Object.values(got))).toEqual(new Set([shown]));
      return Math.round(ms);
    };
    try {
      const few = await time(500);
      const many = await time(4000);
      console.log(`${what}: 500 in ${few} ms, 4000 in ${many} ms`);
      // A list this short takes a few ms, so a moment's pause must not count.
      expect(many, `500 took ${few} ms`).toBeLessThan(Math.max(16 * few, 1000));
    } finally {
      clean(list);
    }
  });
}

// The controls: what the lists say of files the cache does and doesn't know.
for (const [what, list, value, shown] of [
  ['song', LISTS.songs, 200, '03m:20s'],
  ['video', LISTS.videos, 200, '03m:20s'],
] as const) {
  test(`a ${what} whose size changed, or that is not in the cache, has no length yet (the control)`, async ({ request }) => {
    const name = (i: number) => `fpp-tests-000${i}.${list.ext}`;
    try {
      make(list, 2, value);
      putFile(`${MEDIA}/${list.dir}/${name(1)}`, 'another size');
      putFile(`${MEDIA}/${list.dir}/${name(2)}`, '12345678');
      expect(await listed(request, list)).toEqual({ [name(0)]: shown, [name(1)]: null, [name(2)]: null });
      // A cache that is damaged, too old, or not there knows none of them.
      const none = { [name(0)]: null, [name(1)]: null, [name(2)]: null };
      make(list, 1, value);
      inPlayer('touch', '-d', '-31 days', `${MEDIA}/config/${list.cache}`);
      expect(await listed(request, list), 'too old').toEqual(none);
      putFile(`${MEDIA}/config/${list.cache}`, '{"fpp-tests-0000');
      expect(await listed(request, list), 'damaged').toEqual(none);
      inPlayer('rm', `${MEDIA}/config/${list.cache}`);
      expect(await listed(request, list), 'missing').toEqual(none);
    } finally {
      clean(list);
    }
  });
}

// One read now stands for the whole list, so it must not see a cache that is
// being written: storing a value empties the file first, under its lock.
for (const [what, list, value, shown] of [
  ['songs', LISTS.songs, 200, '03m:20s'],
  ['sequences', LISTS.sequences, 40, 40],
] as const) {
  test(`${what} listed while one's value is being stored still have theirs`, async ({ request }) => {
    const cache = `${MEDIA}/config/${list.cache}`;
    try {
      make(list, 3, value);
      docker('exec', '-d', container, 'flock', '-x', cache, 'sh', '-c',
        `cp ${cache} /tmp/fpp-tests-cache; : > ${cache}; sleep 1.5; cat /tmp/fpp-tests-cache > ${cache}; rm /tmp/fpp-tests-cache`);
      await expect.poll(() => inPlayer('stat', '-c', '%s', cache).trim()).toBe('0');
      expect(Object.values(await listed(request, list))).toEqual([shown, shown, shown]);
    } finally {
      clean(list);
    }
  });
}
