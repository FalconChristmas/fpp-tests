import { test, expect } from './fixtures';
import { container, inPlayer } from './container';

// Adding a FrameBuffer overlay model (pixeloverlaymodels.php): offered when
// `fpp -FB` lists one, at the size the screen has.  With none it is not
// offered (overlay-models-framebuffer-button.spec.ts).

test.skip(!container, 'stands in a framebuffer inside the run-web.sh container');

const FPP = '/opt/fpp/src/fpp', FBSET = '/usr/bin/fbset';
test.beforeEach(() => inPlayer('sh', '-c', `mv ${FPP} ${FPP}.fpp-tests; [ -e ${FBSET} ] && mv ${FBSET} ${FBSET}.fpp-tests
  printf '%s\\n' '#!/bin/sh' '[ "$1" = -FB ] && { echo "[\\"fb0\\", \\"fb-gone\\"]"; exit 0; }' 'exec ${FPP}.fpp-tests "$@"' > ${FPP}
  printf '%s\\n' '#!/bin/sh' 'echo "    geometry 1280 720 1280 720 32"' > ${FBSET}; chmod 755 ${FPP} ${FBSET}; touch /dev/fb0`));
test.afterEach(() => inPlayer('sh', '-c', `mv -f ${FPP}.fpp-tests ${FPP}; rm -f ${FBSET} /dev/fb0; [ ! -e ${FBSET}.fpp-tests ] || mv ${FBSET}.fpp-tests ${FBSET}`));

test('a FrameBuffer model is added at the screen\'s own size', async ({ page }) => {
  await page.goto('/pixeloverlaymodels.php');
  expect(await page.evaluate(() => (window as any).FBInfo)).toEqual({ fb0: { Width: 1280, Height: 720 }, 'fb-gone': { Width: 150, Height: 100 } });
  const rows = page.locator('#channelMemMaps > tbody > tr');
  const before = await rows.count();
  await page.locator('button[value="Add"]').click();
  await page.locator('#AddPixelOverlayModel').getByRole('button', { name: 'FrameBuffer' }).click();
  await expect(rows).toHaveCount(before + 1);
  const row = rows.last();
  await expect(row.locator('input.blk')).toHaveValue('fb0');
  await expect(row.locator('.width')).toHaveValue('1280');
  await expect(row.locator('.height')).toHaveValue('720');
  await expect(row.locator('.channels')).toHaveText(String(1280 * 720 * 3));
});
