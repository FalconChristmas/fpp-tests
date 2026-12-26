import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { container, fpp11, FPP11_ONLY, inPlayer } from './container';

// ColorLight panels on a computer.  Windows needs the Npcap driver, and macOS
// an administrator's permission, before a program can send to a receiver card:
// until then the LED Panels tab says how to get it.  Its port list comes from
// the system's own tools, with no speed where that isn't known (a made-up 0
// brought a "too slow" warning up on every port).
//
// Staged with stand-ins for what PHP looks at: the platform, macOS' ifconfig
// and ipconfig, and /dev/bpf0.
//
// Added by: fpp 02cdbdd36.

test.skip(!container, 'sets the platform in /etc/fpp/platform inside the run-web.sh container');
test.skip(!fpp11, FPP11_ONLY);

const PLATFORM = '/etc/fpp/platform';
// config.php calls any platform its list doesn't know "Docker" while this is there.
const MARKER = '/etc/fpp/container';
const ASIDE = '/etc/fpp/container.fpp-tests';
const OUTPUTS = '/home/fpp/media/config/channeloutputs.json';
let savedPlatform = '';
test.beforeEach(() => {
  savedPlatform = inPlayer('sh', '-c', `cat ${PLATFORM} 2>/dev/null || true`);
  inPlayer('sh', '-c', `if [ -e ${OUTPUTS} ]; then mv ${OUTPUTS} ${OUTPUTS}.fpp-tests; fi`);
  // Not enabled: fppd is not to send anything
  inPlayer('sh', '-c', 'printf "%s" "$1" > "$2"', 'sh', JSON.stringify({ channelOutputs: [{
    cfgVersion: 3, type: 'LEDPanelMatrix', subType: 'ColorLight5a75', panelMatrixID: 1, enabled: 0,
    startChannel: 1, channelCount: 32 * 16 * 3, interface: 'en7', ledPanelsWidth: 32, ledPanelsHeight: 16,
    ledPanelsScan: 8, panelWidth: 32, panelHeight: 16, panelScan: 8, ledPanelsSize: '32x16x8',
    ledPanelsLayout: '1x1', colorOrder: 'RGB', gamma: '2.2', brightness: 10, ledPanelsOutputs: 24,
    ledPanelsPanelsPerOutput: 24, firmwareVersion: 0, linkCheck: 1,
    panels: [{ outputNumber: 0, panelNumber: 0, colorOrder: '', xOffset: 0, yOffset: 0, orientation: 'N', row: 0, col: 0 }],
  }] }), OUTPUTS);
});
test.afterEach(() => {
  inPlayer('sh', '-c', savedPlatform ? `printf '%s' '${savedPlatform.trim()}' > ${PLATFORM}` : `rm -f ${PLATFORM}`);
  inPlayer('sh', '-c', `if [ -e ${ASIDE} ]; then mv ${ASIDE} ${MARKER}; fi`);
  inPlayer('sh', '-c', `rm -f ${OUTPUTS}; if [ -e ${OUTPUTS}.fpp-tests ]; then mv ${OUTPUTS}.fpp-tests ${OUTPUTS}; fi`);
  inPlayer('sh', '-c', 'rm -f /usr/local/bin/ipconfig /dev/bpf0; if [ -e /sbin/ifconfig.fpp-tests ]; then mv /sbin/ifconfig.fpp-tests /sbin/ifconfig; elif grep -q fpp-tests /sbin/ifconfig 2>/dev/null; then rm -f /sbin/ifconfig; fi');
});

function asMac(allowed: boolean) {
  inPlayer('sh', '-c', `printf MacOS > ${PLATFORM} && mv ${MARKER} ${ASIDE}`);
  if (allowed) inPlayer('sh', '-c', ': > /dev/bpf0 && chmod 666 /dev/bpf0');
  script('/usr/local/bin/ipconfig', 'echo "en7 en8 en9"');
  inPlayer('sh', '-c', 'if [ -e /sbin/ifconfig ]; then mv /sbin/ifconfig /sbin/ifconfig.fpp-tests; fi');
  script('/sbin/ifconfig', `# fpp-tests
case "$2" in
en7) printf '\\tmedia: autoselect (none)\\n\\tsupported media:\\n\\t\\tmedia 100baseTX mediaopt full-duplex\\n\\t\\tmedia 1000baseT mediaopt full-duplex\\n\\t\\tmedia 10Gbase-T mediaopt full-duplex\\n' ;;
en8) printf '\\tmedia: autoselect (100baseTX <full-duplex>)\\n\\tsupported media:\\n\\t\\tmedia 10baseT/UTP\\n\\t\\tmedia 100baseTX\\n' ;;
en9) printf '\\tmedia: autoselect\\n' ;;
esac`);
}
function script(path: string, body: string) {
  inPlayer('sh', '-c', 'printf "#!/bin/sh\\n%s\\n" "$1" > "$2" && chmod 755 "$2"', 'sh', body, path);
}

async function openPanels(page: Page) {
  page.on('dialog', (d) => d.accept());
  await page.goto('/channeloutputs.php');
  await page.locator('#tab-LEDPanels-tab').click();
  await expect(page.locator('#panelMatrix1 .LEDPanelsInterface')).toBeAttached({ timeout: 15_000 });
}

test('a Mac without permission: the page says where to give it', async ({ page }) => {
  asMac(false);
  await openPanels(page);
  await expect(page.locator('#bpfNeeded')).toBeVisible();
  await expect(page.locator('#bpfNeeded')).toContainText('Allow ColorLight Panels');
  await expect(page.locator('#npcapNeeded')).toHaveCount(0);
});

test('a Mac with permission: no notice, and each port with its highest speed', async ({ page }) => {
  asMac(true);
  await openPanels(page);
  await expect(page.locator('#bpfNeeded')).toHaveCount(0);
  const ports = page.locator('#panelMatrix1 .LEDPanelsInterface');
  await expect(ports.locator('option')).toHaveText(['en7 (10000Mbps)', 'en8 (100Mbps)', 'en9']);
  await page.locator('#panelMatrix1 .LEDPanelsEnabled').check();
  const slow = page.locator('#panelMatrix1 .divLEDPanelWarnings');
  await ports.selectOption('en8');
  await expect(slow).toContainText('does not support 1000+ Mbps');
  await ports.selectOption('en9');
  await expect(slow).toBeEmpty();
});

test('a device: no notice', async ({ page }) => {
  await openPanels(page);
  await expect(page.locator('#bpfNeeded, #npcapNeeded')).toHaveCount(0);
});
