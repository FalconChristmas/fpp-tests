import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { cleanupPipeWire, fakeSoundCards, fakeUsbDevices, writeFile, writeFiles } from './pw-helpers';
import { settingInFile, setSettingInFile } from './settings-file';

// The USB bandwidth check for sound cards: GET /api/pipewire/audio/usb-check
// and the warning the audio groups page shows from it.  Full-speed USB sound
// cards behind one single-TT hub share a 12 Mbit/s budget and cannot all
// play at once.  The topology comes from /proc/asound and /sys: the hub logic
// (UsbFindTTOwner) is run on its own against a sysfs tree built for the test,
// and through the API with both sent to such trees (fakeasound.c); the
// kernel-log half goes through the API with a stand-in dmesg.  dmesg takes no arguments here, as
// the real one does.

test.skip(!container, 'stands in dmesg and a sysfs tree inside the run-web.sh container');

const SYS = '/tmp/fpp-tests-usb';
const DMESG = '/usr/local/bin/dmesg';

test.afterEach(() => inPlayer('rm', '-rf', SYS, DMESG));

// A USB device in the fake sysfs: its speed, and for a hub its protocol
// (1 = one transaction translator for all its ports, 2 = one per port).
function device(path: string, speed: string, protocol = '00', product = path) {
  for (const [k, v] of Object.entries({ speed, bDeviceProtocol: protocol, product })) writeFile(`${SYS}/${path}/${k}`, v + '\n');
}

function ttOwner(path: string) {
  const out = inPlayer('sh', '-c', `cd /opt/fpp/www/api && php -r 'include "controllers/pipewire.php"; ` +
    `echo json_encode(UsbFindTTOwner($argv[1], $argv[2]));' ${path} ${SYS}`);
  return JSON.parse(out);
}

test('full-speed cards behind one single-TT hub share its translator; a multi-TT hub gives each port its own', () => {
  // Feature: e0977461d. A full-speed device's traffic goes through the
  // translator of the nearest high-speed hub above it; cards with the same
  // translator are the ones that cannot all stream.
  device('1-1', '480', '01', 'single-TT hub');
  device('1-1.2', '12');
  device('1-1.3', '12');
  device('2-1', '480', '02', 'multi-TT hub');
  device('2-1.2', '12');
  device('2-1.3', '12');
  device('3-1', '480', '01', 'single-TT hub');
  device('3-1.4', '12', '00', 'full-speed hub');
  device('3-1.4.1', '12');

  expect(ttOwner('1-1.2')).toMatchObject({ hubPath: '1-1', multiTT: false, ttKey: '1-1', hubProduct: 'single-TT hub' });
  expect(ttOwner('1-1.3').ttKey).toBe('1-1');
  expect(ttOwner('2-1.2')).toMatchObject({ hubPath: '2-1', multiTT: true, ttKey: '2-1:2' });
  expect(ttOwner('2-1.3').ttKey).toBe('2-1:3');
  // Through a full-speed hub to the high-speed one above it.
  expect(ttOwner('3-1.4.1')).toMatchObject({ hubPath: '3-1', port: '4', ttKey: '3-1' });
  // On a root port the controller itself speaks full speed: no translator.
  expect(ttOwner('1-2')).toBeNull();
});

test('USB bandwidth errors in the kernel log are reported, and the audio groups page warns of them', async ({ request, page }) => {
  // Feature: e0977461d. The kernel's "Not enough bandwidth" errors are what
  // the failure looks like even when the topology check misses it.
  const clean = await (await request.get('/api/pipewire/audio/usb-check')).json();
  expect(clean).toMatchObject({ status: 'ok', conflicts: [], kernelErrors: [] });

  writeFile(DMESG, '#!/bin/sh\n# fpp-tests stand-in\necho "[   12.345678] usb 1-1.2: Not enough bandwidth for new device state."\n' +
    'echo "[   12.345699] usb 1-1.2: usb_set_interface failed (-28)"\necho "[   13.000000] something else"\n');
  inPlayer('chmod', '755', DMESG);
  const r = await request.get('/api/pipewire/audio/usb-check');
  expect(r.ok(), await r.text()).toBe(true);
  const body = await r.json();
  expect(body.status).toBe('warning');
  expect(body.kernelErrors).toEqual([
    '[   12.345678] usb 1-1.2: Not enough bandwidth for new device state.',
    '[   12.345699] usb 1-1.2: usb_set_interface failed (-28)',
  ]);

  const saved = ['MediaBackend', 'AudioBackend'].map(settingInFile);
  try {
    for (const k of ['MediaBackend', 'AudioBackend']) setSettingInFile(k, 'pipewire');
    await page.goto('/pipewire-audio.php');
    await expect(page.locator('#usbBandwidthWarning')).toContainText('USB audio bandwidth errors found in the kernel log', { timeout: 15_000 });

    // Two cards sharing one translator name the cards and the fix.
    await page.route('**/api/pipewire/audio/usb-check', (rt) => rt.fulfill({ json: {
      status: 'warning', model: '', devices: [], kernelErrors: [],
      conflicts: [{ ttKey: '1-1', hubProduct: 'single-TT hub', cards: [
        { cardNum: 1, cardId: 'Device', product: 'USB Audio A', usbPath: '1-1.2' },
        { cardNum: 2, cardId: 'Device_1', product: 'USB Audio B', usbPath: '1-1.3' }] }] } }));
    await page.reload();
    const box = page.locator('#usbBandwidthWarning');
    await expect(box).toContainText('cannot all play audio at the same time', { timeout: 15_000 });
    await expect(box).toContainText('USB Audio A [Device]');
    await expect(box).toContainText('USB Audio B [Device_1]');
    await expect(box).toContainText('multi-TT');
  } finally {
    ['MediaBackend', 'AudioBackend'].forEach((k, i) => setSettingInFile(k, saved[i]));
  }
});

test('the cards plugged in behind one single-TT hub are named as a conflict, those with bandwidth of their own are not', async ({ request }) => {
  const usb = (bus: number, dev: number, speed: string, product: string, bDeviceProtocol = '00') =>
    ({ busnum: String(bus), devnum: String(dev), speed, product, bDeviceProtocol });
  const cards = [['A', '001/003'], ['B', '001/004'], ['C', '003/002'], ['D', '003/003'], ['E', '001/005'], ['F', '001/006'], ['Onboard', '']];
  try {
    writeFiles(Object.fromEntries(cards.flatMap(([, busDev], i) =>
      (busDev ? [[`/tmp/fpp-tests-fakeasound/card${i}/usbbus`, `${busDev}\n`]] : []))));
    fakeUsbDevices({
      usb1: usb(1, 1, '480', 'root hub'),
      '1-1': usb(1, 2, '480', 'USB2.0 Hub', '01'),
      '1-1.2': usb(1, 3, '12', 'Dongle A'), '1-1.3': usb(1, 4, '12', 'Dongle B'),
      '1-1.2:1.0': usb(1, 3, '12', 'an interface of it'),
      // High speed: it needs no translator.
      '1-1.4': usb(1, 5, '480', 'Interface E'),
      '3-1': usb(3, 9, '480', 'Good Hub', '02'),
      '3-1.1': usb(3, 2, '12', 'Dongle C'), '3-1.2': usb(3, 3, '12', 'Dongle D'),
      // In a port of the player's own.
      '1-2': usb(1, 6, '12', 'Dongle F'),
    });
    fakeSoundCards(cards.map(([id]) => ({ id })));
    const r = await (await request.get('/api/pipewire/audio/usb-check')).json();
    expect(r.status).toBe('warning');
    expect(r.conflicts).toEqual([{ ttKey: '1-1', hubProduct: 'USB2.0 Hub', cards: [
      { cardNum: 0, cardId: 'A', product: 'Dongle A', usbPath: '1-1.2' },
      { cardNum: 1, cardId: 'B', product: 'Dongle B', usbPath: '1-1.3' }] }]);
    expect(r.devices.map((d: any) => [d.cardId, d.usbPath, d.ttKey, d.singleTT])).toEqual([
      ['A', '1-1.2', '1-1', true], ['B', '1-1.3', '1-1', true], ['C', '3-1.1', '3-1:1', false],
      ['D', '3-1.2', '3-1:2', false], ['E', '1-1.4', '', false], ['F', '1-2', '', false]]);
  } finally {
    cleanupPipeWire();
  }
});
