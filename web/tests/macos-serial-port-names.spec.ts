import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// Regression: the serial ports offered to the serial Other outputs (DMX,
// Renard, LOR...) and to serial DMX input were matched against Linux tty
// names only, so on macOS a USB serial adapter -- /dev/cu.usbserial-*,
// /dev/cu.usbmodem* -- was never offered and no serial output or input could
// be set up on a Mac.  The pages now share one list of serial port names,
// which takes the call-out side of macOS's USB serial adapters and leaves out
// its other cu.* devices (Bluetooth, the debug console).
// Fix: "fix(macos): close platform gaps in outputs, audio, fonts and the UI" in fpp.
//
// A file of that name in /dev is all the pages look for, so the Linux
// container stands in for a Mac.

test.skip(!container, 'adds device nodes inside the run-web.sh container');

const NODES = [
  '/dev/ttyS78',
  '/dev/cu.usbserial-FPPTEST1',
  '/dev/cu.usbmodemFPPTEST2',
  '/dev/cu.Bluetooth-Incoming-Port',
  '/dev/cu.debug-console',
];

test.afterEach(() => {
  inPlayer('rm', '-f', ...NODES);
});

for (const [name, path] of [
  ['the Other outputs', '/channeloutputs.php'],
  ['the channel inputs', '/channelinputs.php'],
] as const) {
  test(`${name} page offers macOS USB serial adapters`, async ({ page }) => {
    inPlayer('touch', ...NODES);
    await page.goto(path + '?t=' + Date.now());
    await page.waitForFunction(() => typeof (window as any).SerialDevices !== 'undefined');
    const devs = await page.evaluate(() => Object.keys((window as any).SerialDevices));
    expect(devs, 'the control: a plain ttyS port').toContain('ttyS78');
    expect(devs).toContain('cu.usbserial-FPPTEST1');
    expect(devs).toContain('cu.usbmodemFPPTEST2');
    expect(devs).not.toContain('cu.Bluetooth-Incoming-Port');
    expect(devs).not.toContain('cu.debug-console');
  });
}
