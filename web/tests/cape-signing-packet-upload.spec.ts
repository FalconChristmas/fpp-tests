import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { putFile } from './settings-file';

// Offline signing: the packet signed on another computer is uploaded as a
// file on the Cape Info page (POST /api/cape/eeprom/signingData as a form
// upload; www/api/controllers/cape.php PostSigningData).  The same packet
// sent as a request body is cape-signing-eeprom-data.spec.ts's.

test.skip(!container, 'seeds files inside the run-web.sh container');

const MEDIA = '/home/fpp/media';
const BIN = `${MEDIA}/config/cape-eeprom.bin`, LOC = `${MEDIA}/tmp/eeprom_location.txt`;
const DETECT = '/opt/fpp/scripts/detect_cape';
const HEADER = 'h'.repeat(58);
const pad = (n: number) => String(n).padStart(6, '0');
// One section of n bytes, then the end: what a cape's own EEPROM looks like.
const eeprom = (n: number, fill: string) => `${HEADER}${pad(n)}01${'n'.repeat(64)}${fill.repeat(n)}${pad(0)}`;

let detect = '';
test.beforeEach(() => {
  inPlayer('sh', '-c', `mkdir -p ${MEDIA}/tmp ${MEDIA}/upload && rm -f ${LOC}`);
  detect = inPlayer('cat', DETECT);
  putFile(DETECT, '#!/bin/sh\n');
  inPlayer('chmod', '755', DETECT);
  putFile(BIN, eeprom(10, 'o'));
});
test.afterEach(() => {
  inPlayer('sh', '-c', `rm -f ${BIN} ${MEDIA}/upload/cape-eeprom-Backup-* ${MEDIA}/upload/cape-eeprom-Signed-*`);
  putFile(DETECT, detect);
  inPlayer('chmod', '755', DETECT);
});

async function upload(request: APIRequestContext, content: string) {
  const r = await request.post('/api/cape/eeprom/signingData', {
    multipart: { signingPacket: { name: 'cape-signing-FPP.bin', mimeType: 'application/octet-stream', buffer: Buffer.from(content) } } });
  return r.json();
}
const packet = (image: string) => JSON.stringify({ key: 'FPP-TESTS-KEY', orderID: '12345', eeprom: Buffer.from(image).toString('base64') });
const onCape = (n: number) => inPlayer('sh', '-c', `head -c ${n} ${BIN}`);

test('a signed packet uploaded as a file is written to the cape, and one that is not a packet is refused', async ({ request }) => {
  const before = onCape(200);
  for (const bad of ['', 'not a packet', '{"eeprom": ""}', packet('x'.repeat(200))]) {
    expect(await upload(request, bad), bad.slice(0, 20)).toMatchObject({ Status: 'ERROR', Message: expect.stringContaining('The EEPROM was not changed') });
    expect(onCape(200)).toBe(before);
  }
  const signed = eeprom(10, 's');
  expect(await upload(request, packet(signed))).toEqual({ Status: 'OK', Message: 'EEPROM Signed.' });
  expect(onCape(signed.length)).toBe(signed);
});

test("a full cape's packet, too large for one 32 KB read, is written too", async ({ request }) => {
  test.fail(true, 'only the first 32768 bytes of the uploaded packet are read, so a longer one is cut short and refused (FUTURE.md)');
  const signed = eeprom(26_000, 's');
  expect(await upload(request, packet(signed))).toEqual({ Status: 'OK', Message: 'EEPROM Signed.' });
  expect(onCape(signed.length)).toBe(signed);
});

test("a full cape's packet sent as a request body is written (the control)", async ({ request }) => {
  const signed = eeprom(26_000, 's');
  const r = await request.post('/api/cape/eeprom/signingData', { data: packet(signed), headers: { 'Content-Type': 'application/json' } });
  expect(await r.json()).toEqual({ Status: 'OK', Message: 'EEPROM Signed.' });
  expect(onCape(signed.length)).toBe(signed);
});
