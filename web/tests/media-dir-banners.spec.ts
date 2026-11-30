import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { denying, preloadDeny, unpreloadDeny } from './fakedeny';

// The banners every page shows when the media directory is unusable --
// missing, not writable, short of space or inodes, or a drive /etc/fstab
// mounts there that is not mounted -- and what each says about why.  The
// media directory is moved by rewriting www/media_root.txt for one request,
// as media-dir-and-kiosk.spec.ts does; php-fpm runs as root in the player,
// so "cannot create" and "not writable" are made with paths under /proc and
// /sys, which root cannot write either.

test.skip(!container, 'changes files inside the run-web.sh container');

const ROOT = '/opt/fpp/www/media_root.txt';
// A page with the menu (and so the banners) on a player not set up yet.
const PAGE = '/initialSetup.php';

// The page PAGE renders with media_root.txt holding `bytes` (printf's
// format: \000 is a NUL byte).  Returns the status and body.
async function pageWith(request: APIRequestContext, bytes: string) {
  const saved = inPlayer('cat', ROOT);
  inPlayer('sh', '-c', `printf "$1" > ${ROOT}`, 'sh', bytes);
  try {
    const r = await request.get(PAGE);
    return { status: r.status(), body: await r.text() };
  } finally {
    inPlayer('sh', '-c', `printf '%s' "$1" > ${ROOT}`, 'sh', saved);
  }
}

// The banner's text, tags dropped and whitespace squeezed.
function banner(body: string, what: RegExp) {
  const m = body.match(new RegExp(`<div class="alert alert-danger"><b>WARNING:</b>((?:(?!</div>)[\\s\\S])*?(?:${what.source})[\\s\\S]*?)</div>`));
  return m ? m[1].replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim() : '';
}

test.describe('a media_root.txt that names no usable folder', () => {
  test.afterEach(() => {
    inPlayer('sh', '-c', 'rm -rf /opt/fpp/www/fpp-tests-relative /fpp-tests-relative /tmp/fpp-tests-file /tmp/fpp-tests-loop');
  });

  test('a NUL byte in it leaves the pages up, with the banner, instead of a fatal error', async ({ request }) => {
    // Regression: 24644a06e.  mkdir() threw a ValueError on the NUL, which
    // @ does not silence, so every page and API call died.
    const r = await pageWith(request, '/home/fpp/med\\000ia');
    expect(r.body).not.toMatch(/Fatal error|ValueError|must not contain any null bytes/);
    expect(r.status).toBe(200);
    expect(banner(r.body, /does not/)).toMatch(/the media directory \S+ does not exist/);
  });

  test('a relative path in it is not created under the web server\'s working directory', async ({ request }) => {
    // Regression: 24644a06e.  "fpp-tests-relative/media" was created inside
    // /opt/fpp/www, passed is_dir(), and every setting and upload went there.
    const r = await pageWith(request, 'fpp-tests-relative/media');
    expect(r.status).toBe(200);
    expect(inPlayer('sh', '-c', 'ls -d /opt/fpp/www/fpp-tests-relative /fpp-tests-relative 2>/dev/null; true').trim()).toBe('');
    expect(banner(r.body, /does not/), 'the control: it is reported as missing').toContain('fpp-tests-relative/media does not');
  });

  test('the missing-media banner names the step of the path that fails', async ({ request }) => {
    // Feature: 5b1e3c30c.  The banner said only that the directory did not
    // exist; it now walks the path and names the first step that fails.
    inPlayer('sh', '-c', 'printf x > /tmp/fpp-tests-file && ln -sfn /tmp/fpp-tests-loop /tmp/fpp-tests-loop');
    const cases: Array<[string, string]> = [
      // Under /proc, so mkdir cannot make it.
      ['/proc/fpp-tests-missing/media', 'Why: /proc/fpp-tests-missing does not exist'],
      ['/tmp/fpp-tests-file/media', 'Why: /tmp/fpp-tests-file (root:root 0644) is a file, not a folder'],
      ['/tmp/fpp-tests-loop/media', 'Why: the symlinks under /tmp/fpp-tests-loop/media loop back on themselves'],
      ['fpp-tests-relative/media', 'Why: the path "fpp-tests-relative/media" is not absolute (it does not start with /)'],
      ['/home/fpp/med\\000ia', 'Why: the path in media_root.txt contains a NUL byte'],
    ];
    for (const [root, why] of cases) {
      const text = banner((await pageWith(request, root)).body, /does not/);
      expect(text, root).toContain(`It is set by ${ROOT}.`);
      expect(text, root).toContain(why);
    }
    // And its evidence: the bytes of a media_root.txt holding a NUL, and
    // mkdir's error for the one it could not make.
    expect(banner((await pageWith(request, '/home/fpp/med\\000ia\\n')).body, /does not/))
      .toContain('media_root.txt holds "/home/fpp/med\\x00ia\\x0a" (17 bytes)');
    expect(banner((await pageWith(request, '/proc/fpp-tests-missing/media')).body, /does not/))
      .toMatch(/Details: .*creating it: .*No such file or directory/);
  });
});

test('the not-writable banner gives the folder\'s owner and mode, the web server\'s user and the mount', async ({ request }) => {
  // Feature: 91fb554dc.  Files copied in as root and a root filesystem
  // remounted read-only both landed on a bare "is not writable".  /sys is
  // read-only in the player, even to root.
  const text = banner((await pageWith(request, '/sys/fs')).body, /is not\s+writable/);
  expect(text).toContain('the media directory /sys/fs is not writable.');
  expect(text).toMatch(/Details: \/sys\/fs \(root:root 0755\); web server runs as root \(uid 0, groups [^)]*\); \/sys\/fs is on sysfs mounted at \/sys \(sysfs, READ-ONLY\)\./);
});

test.describe('the free-space banner', () => {
  // What `stat -f` says about the media directory: the banner's only
  // source.  A stand-in earlier in php-fpm's PATH answers for that one call
  // and hands every other on to the real stat.
  const STUB = '/usr/local/bin/stat';
  const ANSWER = '/tmp/fpp-tests-statfs';
  let media = '';
  test.beforeAll(() => {
    media = inPlayer('cat', ROOT).trim();
  });
  test.beforeEach(() => {
    inPlayer('sh', '-c', `printf '%s' "$1" > ${STUB} && chmod 755 ${STUB}`, 'sh',
      `#!/bin/sh\n# fpp-tests-statfs-stub\nif [ "$1" = -f ] && [ "$4" = "${media}" ] && [ -e ${ANSWER} ]; then\n` +
      `  cat ${ANSWER}; exit $(cat ${ANSWER}.rc 2>/dev/null || echo 0)\nfi\nexec /usr/bin/stat "$@"\n`);
  });
  test.afterEach(() => {
    inPlayer('sh', '-c', `rm -f ${STUB} ${ANSWER} ${ANSWER}.rc`);
  });

  // %b %a %S %c %d: blocks, blocks free to users, block size, inodes, inodes free.
  async function withStatfs(request: APIRequestContext, answer: string, rc = 0) {
    inPlayer('sh', '-c', `printf '%s\\n' "$1" > ${ANSWER} && echo ${rc} > ${ANSWER}.rc`, 'sh', answer);
    const body = await (await request.get(PAGE)).text();
    return banner(body, /is running|cannot be read|is there/);
  }

  test('says which problem it is: low on space, out of inodes, or space that cannot be read', async ({ request }) => {
    // Feature: 91fb554dc.  The check blamed the disk whenever free space
    // could not be read (disk_free_space() is false, and false < 50000000)
    // and never noticed a filesystem out of inodes.
    expect(await withStatfs(request, '1000000 10000 4096 100000 50000'))
      .toMatch(new RegExp(`^${media} is running low on space\\. .*Details: 41\\.0 MB free of 4\\.1 GB, 50000 of 100000 inodes free; ${media} is on `));
    expect(await withStatfs(request, '1000000 900000 4096 100000 50'))
      .toMatch(new RegExp(`^${media} is running out of inodes, so new files and folders cannot be created even though space is free\\. .*Details: 3\\.7 GB free of 4\\.1 GB, 50 of 100000 inodes free`));
    expect(await withStatfs(request, `stat: cannot read file system information for '${media}': Input/output error`, 1))
      .toMatch(new RegExp(`^${media} is there, but the free space on it cannot be read\\. .*Details: cannot read file system information for '${media}': Input/output error`));
    // The control: plenty of both is no banner.
    expect(await withStatfs(request, '1000000 900000 4096 100000 90000')).toBe('');
  });
});

test.describe('a media drive /etc/fstab mounts that is not mounted', () => {
  // menu.inc checks only on an FPP image (/etc/fpp/rfs_version), and the
  // Storage page lists devices only off Docker (/etc/fpp/platform).
  let fstab = '';
  let media = '';
  let saved = '';
  const SETTING = '/api/settings/storageDevice';
  test.beforeAll(() => {
    fstab = inPlayer('cat', '/etc/fstab');
    media = inPlayer('cat', ROOT).trim();
  });
  test.beforeEach(async ({ request }) => {
    saved = String((await (await request.get(SETTING)).json()).value ?? '');
  });
  test.afterEach(async ({ request }) => {
    inPlayer('sh', '-c', `printf '%s' "$1" > /etc/fstab; printf '%s' "$2" > ${ROOT}; rm -f /etc/fpp/rfs_version /etc/fpp/platform /dev/sdz1; ` +
      `if [ -e /usr/bin/findmnt.fpp-tests ]; then mv -f /usr/bin/findmnt.fpp-tests /usr/bin/findmnt; fi`, 'sh', fstab, media);
    await request.put(SETTING, { data: saved });
  });

  async function indexWith(request: APIRequestContext, line: string) {
    inPlayer('sh', '-c', `touch /etc/fpp/rfs_version && printf '%s%s\\n' "$1" "$2" > /etc/fstab`, 'sh', fstab, line);
    return banner(await (await request.get(PAGE)).text(), /\/etc\/fstab mounts|show files/);
  }

  // The player as an SD-card Pi whose media folder is /home/fpp/media (a
  // symlink to the real one in the container): media_root.txt names it, and
  // findmnt says the SD card's root partition is what it is on now.
  function onAnSdCard() {
    inPlayer('sh', '-c', `printf '/home/fpp/media' > ${ROOT}; mv /usr/bin/findmnt /usr/bin/findmnt.fpp-tests && ` +
      `printf '#!/bin/sh\\ncase "$*" in *"-T /home/fpp/media"*) echo /dev/mmcblk0p2; exit 0;; esac\\nexec /usr/bin/findmnt.fpp-tests "$@"\\n' > /usr/bin/findmnt && ` +
      'chmod 755 /usr/bin/findmnt');
  }

  test('is named, with its device, on every page', async ({ request }) => {
    // Regression: 87bed5f03.  The check looked for /home/pi/media in
    // /etc/fstab, so on /home/fpp images it never fired.
    expect(await indexWith(request, `/dev/sdz1 ${media} vfat defaults,nofail 0 0`))
      .toMatch(new RegExp(`^/etc/fstab mounts /dev/sdz1 at ${media} but it is not mounted, so `));
    // The controls: a drive marked noauto, and one mounted inside the media
    // directory, are no banner.
    expect(await indexWith(request, `/dev/sdz1 ${media} vfat noauto 0 0`)).toBe('');
    expect(await indexWith(request, `/dev/sdz1 ${media}/music vfat defaults 0 0`)).toBe('');
  });

  test('says in plain words which drive is missing and how to stop using it', async ({ request }) => {
    // Regression: 13e98c1c4 (#3188).  The banner gave the fstab line and
    // "There is no /dev/sdz1 on this system", and nothing about how to get
    // rid of it; the Storage tab could not either (see the next test).
    onAnSdCard();
    const line = '/dev/sdz1 /home/fpp/media vfat defaults,nofail 0 0';
    const advice = 'go to Settings → Storage and, under Storage Device, choose the one marked “current storage device”.';
    expect(await indexWith(request, line)).toBe(
      'FPP is set up to keep your show files on the USB drive (sdz1), but that drive isn\'t connected. ' +
      `Until it is, FPP is saving them to the SD card (mmcblk0p2) instead. If you don't use that drive any more, ${advice}`);
    expect(await (await request.get(PAGE)).text()).toContain('<a href="settings.php?tab=Storage">');
    // Attached but not mounted is a drive that may need checking.
    inPlayer('touch', '/dev/sdz1');
    expect(await indexWith(request, line)).toBe(
      'FPP is set up to keep your show files on the USB drive (sdz1). It\'s connected but couldn\'t be used ' +
      `(it may need checking), so FPP is saving them to the SD card (mmcblk0p2) instead. To stop using it, ${advice}`);
    // A line the Storage tab cannot rewrite is sent to /etc/fstab instead.
    expect(await indexWith(request, 'UUID=1234-ABCD /home/fpp/media vfat defaults,nofail 0 0')).toBe(
      '/etc/fstab mounts UUID=1234-ABCD at /home/fpp/media but it is not mounted, so FPP is saving your show files ' +
      'to the SD card (mmcblk0p2) instead. Fix or remove that line in /etc/fstab.');
    expect(await (await request.get(PAGE)).text()).not.toContain('<a href="settings.php?tab=Storage">');
  });

  test('is listed on the Storage page, so it can be switched off', async ({ request }) => {
    // Regression: 87bed5f03.  The setting showed the boot device the media
    // folder is on instead, so the stale line could not be taken out.
    // The Storage page looks for /home/fpp/media whatever the player's media
    // directory is.
    inPlayer('sh', '-c', `echo 'Raspberry Pi' > /etc/fpp/platform && printf '%s%s\\n' "$1" "/dev/sdz1 /home/fpp/media vfat defaults,nofail 0 0" > /etc/fstab`, 'sh', fstab);
    const body = await (await request.get('/settings-storage.php')).text();
    expect(body).toMatch(/<option value=['"]sdz1['"][^>]*selected[^>]*>sdz1 - \(in \/etc\/fstab, not attached\)<\/option>/);
  });

  test('the Storage page opens on the drive /etc/fstab mounts, not a stale saved Storage Device', async ({ request }) => {
    // Regression: 13e98c1c4 (#3188).  The dropdown opened on the saved
    // storageDevice setting, often already the SD card: a drive attached
    // but not mounted was not listed at all, and a saved value missing from
    // the list made the page save a new one as it loaded, which rewrites
    // /etc/fstab.
    expect((await request.put(SETTING, { data: 'mmcblk0p2' })).ok()).toBe(true);
    inPlayer('sh', '-c', `echo 'Raspberry Pi' > /etc/fpp/platform && printf '%s%s\\n' "$1" "/dev/sdz1 /home/fpp/media vfat defaults,nofail 0 0" > /etc/fstab`, 'sh', fstab);
    const storage = async () => {
      const body = await (await request.get('/settings-storage.php')).text();
      const select = body.match(/<select id='storageDevice'[\s\S]*?<\/select>/)?.[0] ?? '';
      return {
        selected: [...select.matchAll(/<option value='([^']*)' selected>([^<]*)<\/option>/g)].map((m) => `${m[1]}: ${m[2]}`),
        savesOnLoad: body.includes('is no longer available. Auto-updating to'),
      };
    };
    expect(await storage(), 'not attached').toEqual({ selected: ['sdz1: sdz1 - (in /etc/fstab, not attached)'], savesOnLoad: false });
    inPlayer('touch', '/dev/sdz1');
    expect(await storage(), 'attached, not mounted').toEqual({ selected: ['sdz1: sdz1 - (in /etc/fstab)'], savesOnLoad: false });
  });
});

test.describe('a media_root.txt that cannot be used at all', () => {
  // When the file that names the media directory is itself broken there is
  // no path to walk, so the banner has to blame the file.  An empty one is
  // what a full SD card leaves of a rewrite; a root-only one (0600 after a
  // sudo edit) is unreadable to the web user, though fppd, as root, reads it.
  test.beforeAll(() => preloadDeny());
  test.afterAll(() => {
    unpreloadDeny();
    inPlayer('sh', '-c', `if [ -d ${ROOT} ]; then rmdir ${ROOT} && mv ${ROOT}.fpp-tests ${ROOT}; fi`);
  });

  test('says whether it is empty, a folder or unreadable, and is silent while it is fine', async ({ request }) => {
    // Feature: 5b1e3c30c.
    const healthy = await (await request.get(PAGE)).text();
    expect(banner(healthy, /does not|is not\s+writable/), 'the control: no banner with the player\'s own file').toBe('');

    expect(banner((await pageWith(request, '')).body, /does not/)).toMatch(
      new RegExp(`It is set by ${ROOT}\\. Why: ${ROOT} \\(root:root 0644\\) is empty\\.$`));

    const saved = inPlayer('cat', ROOT);
    inPlayer('sh', '-c', `mv ${ROOT} ${ROOT}.fpp-tests && mkdir -m 755 ${ROOT}`);
    let body = '';
    try {
      body = await (await request.get(PAGE)).text();
    } finally {
      inPlayer('sh', '-c', `rmdir ${ROOT} && mv ${ROOT}.fpp-tests ${ROOT}`);
    }
    expect(inPlayer('cat', ROOT)).toBe(saved);
    expect(banner(body, /does not/)).toMatch(new RegExp(`Why: ${ROOT} \\(root:root 0755\\) is a folder, not a file; ` +
      'fppd runs as root and reads it, so fppd and the web pages may be using different media folders\\. ' +
      'Details: web server runs as root \\(uid 0, groups [^)]*\\)\\.$'));

    body = await denying({ read: [ROOT] }, async () => (await request.get(PAGE)).text());
    expect(banner(body, /does not/)).toMatch(new RegExp(`Why: the web server cannot read ${ROOT} \\(root:root 0644\\); ` +
      'fppd runs as root and reads it, so fppd and the web pages may be using different media folders\\. ' +
      'Details: web server runs as root \\(uid 0, groups [^)]*\\)\\.$'));
    expect(banner(await (await request.get(PAGE)).text(), /does not/), 'and gone once it can be read again').toBe('');
  });
});

test.describe('a media folder on a drive that is not mounted', () => {
  // The usual shape: the media folder is a symlink onto a USB drive's mount
  // point, and the drive did not mount.  The link dangles, so config.php's
  // mkdir only says "File exists", and the banner has to say which step is
  // missing and that /etc/fstab expected a drive there.
  const LINK = '/tmp/fpp-tests-media';
  const MOUNT = '/tmp/fpp-tests-usb';
  let fstab = '';
  test.beforeAll(() => {
    fstab = inPlayer('cat', '/etc/fstab');
  });
  test.beforeEach(() => {
    inPlayer('ln', '-sfn', `${MOUNT}/media`, LINK);
  });
  test.afterEach(() => {
    inPlayer('sh', '-c', `printf '%s' "$1" > /etc/fstab; rm -rf ${LINK} ${MOUNT}`, 'sh', fstab);
  });

  async function whyWith(request: APIRequestContext, lines: string) {
    inPlayer('sh', '-c', 'printf \'%s%s\\n\' "$1" "$2" > /etc/fstab', 'sh', fstab, lines);
    return banner((await pageWith(request, LINK)).body, /does not/);
  }

  test('names the missing mount point and the /etc/fstab line that should have filled it', async ({ request }) => {
    // Feature: 5b1e3c30c.
    const text = await whyWith(request, `/dev/sdz1 ${MOUNT} vfat defaults,nofail 0 0\n` +
      // The controls: a line for a mount that is there (/tmp is a tmpfs),
      // and one for somewhere off the path, are not mentioned.
      'tmpfs /tmp tmpfs defaults 0 0\n/dev/sdy1 /tmp/fpp-tests-elsewhere vfat defaults 0 0');
    expect(text).toContain(`Why: ${MOUNT} does not exist.`);
    expect(text).toContain(`Details: ${LINK} is a symlink to ${MOUNT}/media; `);
    expect(text).toContain('; /tmp is on tmpfs mounted at /tmp (tmpfs); ');
    expect(text).toMatch(new RegExp(`; /etc/fstab mounts /dev/sdz1 at ${MOUNT} but nothing is mounted there\\.$`));
    expect(text).not.toContain('sdy1');
    expect(text).not.toContain('tmpfs at /tmp');
    // mkdir on a dangling link only ever says "File exists": not evidence.
    expect(text).not.toContain('creating it');

    expect(await whyWith(request, `/dev/sdz1 ${MOUNT} vfat noauto 0 0`))
      .toMatch(new RegExp(`; /etc/fstab mounts /dev/sdz1 at ${MOUNT} but nothing is mounted there \\(it is marked noauto\\)\\.$`));
  });

  test('is gone once the drive is there', async ({ request }) => {
    // The control: the same link and fstab line with the folder present.
    inPlayer('mkdir', '-p', `${MOUNT}/media`);
    expect(await whyWith(request, `/dev/sdz1 ${MOUNT} vfat defaults,nofail 0 0`)).toBe('');
  });
});

test.describe('the step of the path the walk stops at', () => {
  // How MediaDirectoryProblem() walks the path: into each folder it can
  // enter, through symlinks (relative ones, . and ..) as the kernel does,
  // and stopping with the reason at the first step that fails.
  test.beforeAll(() => preloadDeny());
  test.afterAll(() => {
    unpreloadDeny();
    inPlayer('sh', '-c', 'chmod -f 755 /tmp/fpp-tests-noenter; rm -rf /tmp/fpp-tests-noenter /tmp/fpp-tests-hop*');
  });

  test('is a folder the web server cannot enter, with who it runs as', async ({ request }) => {
    // Feature: 5b1e3c30c.  A home folder or drive the web user (fpp) has no
    // search permission on.  fakedeny.so makes is_executable() say no, as
    // php-fpm runs as root here; media under it is a dangling link, so
    // config.php's mkdir cannot make it either.
    inPlayer('sh', '-c', 'mkdir -m 700 /tmp/fpp-tests-noenter && ln -s /proc/fpp-tests-missing /tmp/fpp-tests-noenter/media');
    const text = await denying({ enter: ['/tmp/fpp-tests-noenter'] },
      async () => banner((await pageWith(request, '/tmp/fpp-tests-noenter/media')).body, /does not/));
    // (mkdir's "File exists" after it is this setup's dangling link.)
    expect(text).toMatch(new RegExp('Why: the web server cannot enter /tmp/fpp-tests-noenter \\(root:root 0700\\)\\. ' +
      'Details: web server runs as root \\(uid 0, groups [^)]*\\); /tmp/fpp-tests-noenter is on tmpfs mounted at /tmp \\(tmpfs\\)[;.]'));
    // The control: once it can go in, the walk carries on to the real gap.
    expect(banner((await pageWith(request, '/tmp/fpp-tests-noenter/media')).body, /does not/))
      .toContain('Why: /proc/fpp-tests-missing does not exist.');
  });

  test('follows relative symlinks through . and .., and lists only the first eight', async ({ request }) => {
    // Feature: 5b1e3c30c.  Ten links, each relative, the last climbing out
    // of /tmp with ./.. to a folder under /proc that is not there.
    const hops = Array.from({ length: 10 }, (_, i) => `/tmp/fpp-tests-hop${i}`);
    inPlayer('sh', '-c', hops.slice(0, 9).map((h, i) => `ln -sfn fpp-tests-hop${i + 1} ${h}`).join(' && ') +
      ` && ln -sfn ./../proc/fpp-tests-missing/media ${hops[9]}`);
    const text = banner((await pageWith(request, hops[0])).body, /does not/);
    expect(text).toContain('Why: /proc/fpp-tests-missing does not exist.');
    expect(text).toContain('Details: ' + hops.slice(0, 8).map((h, i) => `${h} is a symlink to fpp-tests-hop${i + 1}`).join('; ') +
      '; and 2 more symlinks; /proc (');
    expect(text).not.toContain('creating it');
  });

  test('is a name too long to look up, with the error', async ({ request }) => {
    // Feature: 5b1e3c30c.  Any lookup error but "not there" is given as is.
    const long = `/tmp/${'x'.repeat(300)}`;
    expect(banner((await pageWith(request, `${long}/media`)).body, /does not/))
      .toContain(`Why: ${long} cannot be looked up: File name too long.`);
  });
});
