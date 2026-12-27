import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { keepingFile, keepingSettings } from './privacy-helpers';
import { MEDIA, exists, putFile, readFile, setSettingInFile } from './settings-file';

// Settings that are not only stored but applied to the system at once
// (ApplySetting() in www/common/settings.php, which a restore runs too): the
// time zone, the passwords, the cape chosen by hand, the Pi's boot files.
// The programs they end in are stand-ins that record what they were asked,
// in /usr/local, which sudo's path has first; what fppinit then does with it
// is in scenarios/test_fppinit*.py.

test.skip(!container, 'needs the player run-web.sh serves (FPP_TESTS_WEB_CONTAINER)');

const LOG = '/tmp/fpp-tests-apply.log';
const MARK = 'fpp-tests-apply-stub';
const put = async (request: APIRequestContext, name: string, value: string) => {
  const r = await request.put(`/api/settings/${name}?skipBackup=1`, { data: value, headers: { 'Content-Type': 'text/plain' } });
  expect(r.status(), `${name}=${value}: ${await r.text()}`).toBe(200);
};
const calls = () => inPlayer('sh', '-c', `cat ${LOG} 2>/dev/null || true`).split('\n').filter(Boolean);
const script = (path: string, body: string) => {
  putFile(path, `#!/bin/sh\n# ${MARK}\n${body}\n`);
  inPlayer('chmod', '755', path);
};
// A program of the player's (path) records its arguments while fn runs.
const recording = <T>(path: string, fn: () => Promise<T>, more = '') => keepingFile(path, () => {
  script(path, `echo "$(basename $0) $*" >> ${LOG}\n${more}`);
  return fn();
});

test.beforeEach(() => { inPlayer('rm', '-f', LOG); });
test.afterEach(() => { inPlayer('rm', '-f', LOG); });

test.describe('the time zone', () => {
  const asDevice = (fn: () => Promise<void>) => keepingSettings(() => keepingFile('/etc/timezone', () => keepingFile('/etc/localtime',
    () => keepingFile('/etc/fpp/container', async () => {
      inPlayer('rm', '-f', '/etc/fpp/container', '/etc/timezone');
      putFile('/etc/timezone', 'Europe/London\n');
      await fn();
    }))));

  test('is set with timedatectl on a device, and /etc/timezone kept in step', async ({ request }) => {
    await asDevice(() => recording('/usr/local/bin/timedatectl', async () => {
      await put(request, 'TimeZone', 'America/Chicago');
      expect(calls()).toEqual(['timedatectl set-timezone America/Chicago']);
      expect(readFile('/etc/timezone').trim()).toBe('America/Chicago');
    }));
  });

  test('that timedatectl refuses does not end up in /etc/timezone', async ({ request }) => {
    await asDevice(() => recording('/usr/local/bin/timedatectl', async () => {
      await put(request, 'TimeZone', 'America/Chicago');
      expect(calls()).toHaveLength(1);
      expect(readFile('/etc/timezone').trim()).toBe('Europe/London');
    }, 'exit 1'));
  });
});

test.describe('the passwords', () => {
  const HTPASSWD = `${MEDIA}/config/.htpasswd`;

  test('a one-core board keeps the UI password as a hash it can check quickly', async ({ request }) => {
    // Every request checks it: bcrypt on a Pi Zero or BeagleBone made the pages crawl.
    await keepingSettings(() => keepingFile(HTPASSWD, () => keepingFile('/usr/local/bin/nproc', async () => {
      script('/usr/local/bin/nproc', 'echo 1');
      await put(request, 'password', 'fpp-tests pass');
      const hash = '{SHA}' + inPlayer('sh', '-c', "printf %s 'fpp-tests pass' | openssl dgst -sha1 -binary | base64").trim();
      expect(readFile(HTPASSWD)).toBe(`admin:${hash}\nfpp:${hash}\n`);
    })));
  });

  test('the OS password is set to the one saved when turned on, and to the default when off', async ({ request }) => {
    await keepingSettings(() => keepingFile('/usr/local/sbin/chpasswd', async () => {
      script('/usr/local/sbin/chpasswd', `cat >> ${LOG}`);
      setSettingInFile('osPassword', "it's $HOME");
      await put(request, 'osPasswordEnable', '1');
      expect(calls()).toEqual(["fpp:it's $HOME"]);
      await put(request, 'osPasswordEnable', '0');
      expect(calls()[1]).toBe('fpp:falcon');
    }));
  });
});

test.describe('a cape chosen by hand', () => {
  const EEPROM = `${MEDIA}/config/cape-eeprom.bin`;
  const withCape = (fn: () => Promise<void>) => keepingSettings(() => keepingFile(EEPROM,
    () => recording('/opt/fpp/src/fppcapedetect', fn)));

  test("has its EEPROM image put in place and detected, and None takes it away", async ({ request }) => {
    const [image] = inPlayer('sh', '-c', 'cd /opt/fpp/capes/bbb && ls *-eeprom.bin').trim().split('\n');
    await withCape(async () => {
      await put(request, 'InstalledCape', image.replace('-eeprom.bin', ''));
      inPlayer('cmp', EEPROM, `/opt/fpp/capes/bbb/${image}`);
      expect(calls()).toEqual(['fppcapedetect ']);
      await put(request, 'InstalledCape', '--None--');
      expect(exists(EEPROM)).toBe(false);
      expect(calls()).toHaveLength(2);
    });
  });

  test('that this board has no image for leaves the EEPROM there was', async ({ request }) => {
    await withCape(async () => {
      putFile(EEPROM, 'fpp-tests');
      await put(request, 'InstalledCape', 'fpp-tests-none');
      expect(readFile(EEPROM)).toBe('fpp-tests');
      expect(calls()).toEqual([]);
    });
  });
});

for (const [setting, step] of [['DisablePiRTC', 'setupPiRTC'], ['DisableHDMICECInit', 'setupHDMICEC'], ['WifiAntenna', 'setupWifiAntenna'],
  ['Pi16KPageKernel', 'setup16KPageKernel'], ['UseNTPFromDHCP', 'applyNTPFromDHCP']]) {
  test(`${setting} is applied by fppinit ${step}, once it is stored`, async ({ request }) => {
    await keepingSettings(() => recording('/opt/fpp/src/fppinit', async () => {
      await put(request, setting, '1');
      // UseNTPFromDHCP's runs in the background.
      await expect.poll(calls).toEqual([`fppinit ${step}`, `${setting} = "1"`]);
    }, `grep '^${setting} ' ${MEDIA}/settings >> ${LOG}`));
  });
}

test('choosing a real time clock sets it from the system clock', async ({ request }) => {
  await keepingSettings(() => recording('/opt/fpp/src/fpprtc', async () => {
    await put(request, 'piRTC', '2');
    expect(calls()).toEqual(['fpprtc set']);
  }));
});

test.describe("the Pi's kernel command line", () => {
  const CMDLINE = '/boot/cmdline.txt';
  const BASE = 'console=tty1 root=PARTUUID=fpp-tests-02 rootwait';
  const asPi = (fn: () => Promise<void>) => keepingSettings(() => keepingFile('/etc/fpp/platform', async () => {
    if (exists('/boot/firmware') || exists(CMDLINE)) throw new Error('the player already has a cmdline.txt');
    putFile('/etc/fpp/platform', 'Raspberry Pi\n');
    putFile(CMDLINE, `${BASE}\n`);
    try {
      await fn();
    } finally {
      inPlayer('rm', '-f', CMDLINE);
    }
  }));
  const blank = () => readFile(CMDLINE).trim().split(/\s+/).filter((o) => o.startsWith('consoleblank='));

  test('gets a screen blanking time, and loses it when blanking is turned off', async ({ request }) => {
    await asPi(async () => {
      await put(request, 'screensaverTimeout', '0');
      await put(request, 'screensaver', '1');
      expect(blank()).toHaveLength(1);
      // 0 minutes would be the kernel's "never".
      expect(blank()[0]).not.toBe('consoleblank=0');
      await put(request, 'screensaver', '0');
      expect(readFile(CMDLINE).trim()).toBe(BASE);
    });
  });

  test('has the screen blank after the minutes chosen', async ({ request }) => {
    test.fail(true, "the minutes are written as the kernel's seconds: 5 minutes blanks after 5 s (FUTURE.md)");
    await asPi(async () => {
      await put(request, 'screensaverTimeout', '5');
      await put(request, 'screensaver', '1');
      expect(blank()).toEqual(['consoleblank=300']);
    });
  });

  test('has no blanking left when it is turned off after being saved twice', async ({ request }) => {
    test.fail(true, 'each save appends another consoleblank=, and turning it off takes away only the last (FUTURE.md)');
    await asPi(async () => {
      await put(request, 'screensaver', '1');
      await put(request, 'screensaver', '1');
      await put(request, 'screensaver', '0');
      expect(blank()).toEqual([]);
    });
  });

  test('gets a new blanking time when only the time is changed', async ({ request }) => {
    test.fail(true, 'screensaverTimeout is stored and asks for a reboot, but nothing applies it (FUTURE.md)');
    await asPi(async () => {
      await put(request, 'screensaverTimeout', '1');
      await put(request, 'screensaver', '1');
      const before = blank();
      await put(request, 'screensaverTimeout', '20');
      expect(blank()).not.toEqual(before);
    });
  });

  test('is not made of Force HDMI alone when it could not be read', async ({ request }) => {
    // A cmdline.txt with no root= does not boot.
    await asPi(async () => {
      putFile(CMDLINE, '');
      await put(request, 'ForceHDMI', '1');
      expect(readFile(CMDLINE)).toBe('');
      // The control.
      putFile(CMDLINE, `${BASE}\n`);
      await put(request, 'ForceHDMI', '1');
      expect(readFile(CMDLINE).trim()).toBe(`${BASE} vc4.force_hotplug=0x03`);
    });
  });
});
