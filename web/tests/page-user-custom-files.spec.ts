import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, putFile } from './settings-file';
import { keepingFile } from './privacy-helpers';
import { PLUGINS, sh } from './plugin-repo';

// What a user or a plugin adds to every page: config/custom.css and custom.js,
// and a plugin's own menu.inc.

test.skip(!container, 'puts files in the run-web.sh container');

test("a user's custom.css and custom.js are on every page, a changed one fetched anew", async ({ page }) => {
  const css = `${MEDIA}/config/custom.css`, js = `${MEDIA}/config/custom.js`;
  await keepingFile(css, () => keepingFile(js, async () => {
    putFile(css, 'body { --fpp-tests-custom: 7; }\n');
    putFile(js, 'window.fppTestsCustom = 7;\n');
    for (const path of ['/index.php', '/about.php']) {
      await page.goto(path);
      expect(await page.evaluate(() => (window as any).fppTestsCustom), path).toBe(7);
      expect(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--fpp-tests-custom').trim()), path).toBe('7');
    }
    const ref = () => page.locator('script[src*="custom.js"]').getAttribute('src');
    const first = await ref();
    inPlayer('touch', '-d', '2030-01-01', js);
    await page.reload();
    expect(await ref()).not.toBe(first);
  }));
  await page.goto('/about.php');
  await expect(page.locator('script[src*="custom.js"], link[href*="custom.css"]')).toHaveCount(0);
});

test("a plugin's menu.inc puts its entries in each menu it names, under Plugins", async ({ page }) => {
  const name = 'fpp-tests-menuinc';
  const dir = `${PLUGINS}/${name}`;
  sh(`rm -rf '${dir}' && mkdir -p '${dir}'`);
  try {
    putFile(`${dir}/pluginInfo.json`, JSON.stringify({ name, repoName: name, author: 'fpp-tests', description: 'fpp-tests plugin',
      versions: [{ minFPPVersion: '0', maxFPPVersion: '0', branch: 'master', sha: '' }] }));
    // As in the plugin template: menu.inc is told which menu is being drawn.
    putFile(`${dir}/menu.inc`, `<? if ($menu == 'content') { ?><li><a href="plugin.php?plugin=${name}&page=c.php">fpp-tests Content</a></li><? } ?>`);
    await page.goto('/about.php');
    const entry = page.locator('#fppMenu a.dropdown-item', { hasText: 'fpp-tests Content' });
    await expect(entry).toHaveCount(1);
    await expect(entry).toHaveAttribute('href', new RegExp(`plugin\\.php\\?_menu=content&plugin=${name}`));
    const menu = page.locator('#fppMenu .dropdown-menu', { has: page.locator('a', { hasText: 'fpp-tests Content' }) });
    await expect(menu.locator('.dropdown-header', { hasText: 'Plugins' })).toHaveCount(1);
  } finally {
    sh(`rm -rf '${dir}'`);
  }
});
