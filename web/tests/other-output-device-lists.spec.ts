import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// The devices the Other outputs are offered, as the page finds them: serial
// ports by the names that stay with an adapter, a cape's own port labels,
// uDMX adapters, and the GPIOs a cape shows or hides.  An output saved on a
// port this start did not find has to keep it: Save writes every row.
//
// Devices are stand-ins (files and links in /dev; the page's own copy reads
// USB from a stand-in of sysfs); outputs are saved disabled.

test.skip(!container, "changes the player's output config and adds device nodes");

const CAPE_INFO = '/home/fpp/media/tmp/cape-info.json';
const MODULES = '/opt/fpp/www/co-other-modules.php';
const USB = '/tmp/fpp-tests-usb';
const DEV = { usb0: '/dev/ttyUSB7', usb1: '/dev/ttyUSB8', byId: '/dev/serial/by-id', byPath: '/dev/serial/by-path' };

let before: string | null = null;
let savedCape = '';
test.beforeEach(async ({ request }) => {
  const r = await request.get('/api/channel/output/co-other');
  before = r.ok() ? await r.text() : null;
  savedCape = inPlayer('sh', '-c', `cat ${CAPE_INFO} 2>/dev/null | base64 -w0`).trim();
});
test.afterEach(async ({ request }) => {
  await request.post('/api/channel/output/co-other', { data: Buffer.from(before ?? '{"channelOutputs": []}') });
  inPlayer('sh', '-c', savedCape ? `echo '${savedCape}' | base64 -d > ${CAPE_INFO}` : `rm -f ${CAPE_INFO}`);
  inPlayer('sh', '-c', `rm -rf ${DEV.usb0} ${DEV.usb1} ${DEV.byId}/*fpptests* ${DEV.byPath}/*fpptests* ${USB}; rmdir ${DEV.byId} ${DEV.byPath} /dev/serial 2>/dev/null; true`);
});

const cape = (more: object) => putFile(CAPE_INFO, JSON.stringify({ id: 'FppTests', name: 'fpp-tests cape', version: '1.0',
  serialNumber: 'SN0001', provides: ['all'], verifiedKeyId: 'ft', ...more }));
async function open(page: Page, request: APIRequestContext, category: string, outputs: object[]) {
  const w = await request.post('/api/channel/output/co-other', { data: { channelOutputs: outputs } });
  expect(w.ok(), await w.text()).toBe(true);
  await show(page, category, outputs.length);
}
async function show(page: Page, category: string, count: number) {
  await page.goto('/channeloutputs.php?t=' + Date.now());
  await expect(rows(page, category)).toHaveCount(count, { timeout: 15_000 });
  await page.locator(`#tab-other-${category}-tab`).click();
}
const rows = (page: Page, category: string) => page.locator(`#tblOther-${category} > tbody > tr`);
async function save(page: Page, request: APIRequestContext, category: string) {
  const posted = page.waitForResponse((r) => r.url().includes('/api/channel/output/co-other') && r.request().method() === 'POST');
  await page.locator(`#tab-other-${category} input[value="Save"]:not(.Zebra_Pin_Clone *)`).click();
  expect((await posted).ok()).toBe(true);
  return (await (await request.get('/api/channel/output/co-other')).json()).channelOutputs as any[];
}
const options = (row: ReturnType<Page['locator']>, select: string) => row.locator(`select.${select} option`)
  .evaluateAll((os) => Object.fromEntries(os.map((o: any) => [o.value, o.textContent])));

const dmx = (device: string, description: string, startChannel: number) =>
  ({ type: 'DMX-Pro', enabled: 0, startChannel, channelCount: 512, device, description });

test('a serial output can be put on an adapter by a name that stays with it, or a port of the cape by its label', async ({ page, request }) => {
  // ttyUSB<n> goes by the order adapters are found in.  One with a serial
  // number has a by-id name; one without shares that with its like, so it is
  // offered by the socket it is in.
  inPlayer('sh', '-c', `touch ${DEV.usb0} ${DEV.usb1} && mkdir -p ${DEV.byId} ${DEV.byPath} &&
    ln -sfn ../../ttyUSB7 ${DEV.byId}/usb-fpptests_A1-if00 && ln -sfn ../../ttyUSB7 ${DEV.byPath}/fpptests-1.1 &&
    ln -sfn ../../ttyUSB8 ${DEV.byPath}/fpptests-1.2`);
  cape({ 'tty-labels': { 'fpptests-DMX1': 'ttyS1' } });
  const unplugged = dmx('serial/by-id/usb-fpptests_gone-if00', 'not here today', 1025);
  await open(page, request, 'DMXSerial', [dmx('ttyUSB7', 'roof', 1), dmx('ttyUSB8', 'porch', 513), unplugged, dmx('ttyUSB7', 'gate', 1537)]);
  const row = (n: number) => rows(page, 'DMXSerial').nth(n);
  const offered = await options(row(0), 'device');
  expect(offered).toMatchObject({ 'ttyUSB7': 'ttyUSB7', 'serial/by-id/usb-fpptests_A1-if00': 'usb-fpptests_A1-if00 -> ttyUSB7',
    'serial/by-path/fpptests-1.2': 'fpptests-1.2 -> ttyUSB8', 'fpptests-DMX1': 'fpptests-DMX1' });
  await row(0).locator('select.device').selectOption('serial/by-id/usb-fpptests_A1-if00');
  await row(1).locator('select.device').selectOption('serial/by-path/fpptests-1.2');
  await row(3).locator('select.device').selectOption('fpptests-DMX1');
  const now = await save(page, request, 'DMXSerial');
  expect(now.map((o) => [o.description, o.device, o.startChannel])).toEqual([['roof', 'serial/by-id/usb-fpptests_A1-if00', 1],
    ['porch', 'serial/by-path/fpptests-1.2', 513], ['not here today', unplugged.device, 1025], ['gate', 'fpptests-DMX1', 1537]]);
  await show(page, 'DMXSerial', 4);
  await expect(row(0).locator('select.device')).toHaveValue('serial/by-id/usb-fpptests_A1-if00');
  await expect(row(1).locator('select.device')).toHaveValue('serial/by-path/fpptests-1.2');
  await expect(row(3).locator('select.device')).toHaveValue('fpptests-DMX1');
});

test('each uDMX adapter plugged in is offered, by its serial number or its socket, and the one chosen is saved', async ({ page, request }) => {
  const usb = (name: string, vendor: string, product: string, serial = '') => `mkdir -p ${USB}/${name} && echo ${vendor} > ${USB}/${name}/idVendor &&
    echo ${product} > ${USB}/${name}/idProduct ${serial && `&& echo ${serial} > ${USB}/${name}/serial`}`;
  const real = '"/sys/bus/usb/devices"';
  inPlayer('sh', '-c', [usb('1-1.1', '16c0', '05dc', 'FT0042'), usb('1-1.2', '03EB', '8888'), usb('1-1.3', '0403', '6001', 'NOTUDMX'),
    `grep -qF '${real}' ${MODULES}`, `sed -i 's#${real}#"${USB}"#' ${MODULES}`].join(' && '));
  try {
    const drawn = async () => (await (await request.get('/channeloutputs.php')).text()).includes('uDMX @ 1-1.2');
    // opcache looks at the changed file again after a few seconds.
    await expect.poll(drawn, { timeout: 15_000 }).toBe(true);
    const udmx = (device: string, startChannel: number) => ({ type: 'UDMX', enabled: 0, startChannel, channelCount: 512, device, description: `at ${startChannel}` });
    await open(page, request, 'DMXSerial', [udmx('', 1), udmx('1-1.2', 513)]);
    const [first, second] = [0, 1].map((n) => rows(page, 'DMXSerial').nth(n).locator('select.device'));
    const offered = await options(rows(page, 'DMXSerial').first(), 'device');
    delete offered[''];
    expect(offered).toEqual({ 'FT0042': 'uDMX (serial FT0042)', '1-1.2': 'uDMX @ 1-1.2' });
    // None chosen is fppd's "the first one found".
    await expect(first).toHaveValue('');
    await expect(second).toHaveValue('1-1.2');
    await first.selectOption('FT0042');
    expect((await save(page, request, 'DMXSerial')).map((o) => [o.type, o.device, o.startChannel])).toEqual([['UDMX', 'FT0042', 1], ['UDMX', '1-1.2', 513]]);
  } finally {
    inPlayer('sed', '-i', `s#"${USB}"#${real}#`, MODULES);
    await expect.poll(async () => (await (await request.get('/channeloutputs.php')).text()).includes('uDMX @ 1-1.2'), { timeout: 15_000 }).toBe(false);
  }
});

const gpio = (pin: string, startChannel: number) => ({ type: 'GPIO', enabled: 0, startChannel, channelCount: 1, pin, invert: 0, pwm: 0, description: `on ${pin}` });

test('a cape says which GPIOs an output can have', async ({ page, request }) => {
  await open(page, request, 'GPIO', [gpio('TF-3', 10)]);
  const pins = async () => Object.keys(await options(rows(page, 'GPIO').first(), 'gpio')).sort();
  expect(await pins(), 'the control: no cape').toEqual(expect.arrayContaining(['TF-1', 'TF-2', 'TF-3', 'TF-4', 'TF-5']));

  cape({ show: { gpio: ['^TF-[1-4]$'] }, hide: { gpio: ['^TF-2$'] } });
  await show(page, 'GPIO', 1);
  expect(await pins()).toEqual(['TF-1', 'TF-3', 'TF-4']);
  await expect(rows(page, 'GPIO').first().locator('select.gpio')).toHaveValue('TF-3');
  await rows(page, 'GPIO').first().locator('select.gpio').selectOption('TF-4');
  expect((await save(page, request, 'GPIO')).map((o) => [o.pin, o.startChannel])).toEqual([['TF-4', 10]]);
});

test('an output on a GPIO its cape now hides keeps that GPIO through a save', async ({ page, request }) => {
  cape({ hide: { gpio: ['^TF-2$'] } });
  await open(page, request, 'GPIO', [gpio('TF-2', 10), gpio('TF-3', 11)]);
  expect((await save(page, request, 'GPIO')).map((o) => [o.pin, o.startChannel])).toEqual([['TF-2', 10], ['TF-3', 11]]);
});
