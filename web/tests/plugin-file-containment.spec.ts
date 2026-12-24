import { test, expect } from './fixtures';
import { container } from './container';
import { PLUGINS, sh, writeFile } from './plugin-backfill';

// plugin.php serves a plugin's files and runs its pages.  Both come from the
// request's file= and page=, so what they may name is held to the plugin's own
// directory: no ".git" (its config can hold a clone's token), no other
// plugin, and no link that leads out.

test.skip(!container, 'seeds plugins inside the run-web.sh container');

const NAME = 'fpp-tests-contain';
const DIR = `${PLUGINS}/${NAME}`;
// The name starts with the first one's: a plain prefix check takes it as inside.
const OTHER = `${DIR}-other`;
const SECRET = 'fpp-tests-secret';

test.beforeEach(() => {
  sh(`rm -rf ${DIR} ${OTHER}`);
  writeFile(`${DIR}/pluginInfo.json`, `{"name":"${NAME}","repoName":"${NAME}"}`);
  writeFile(`${DIR}/help/ok.txt`, 'fpp-tests-ok');
  writeFile(`${DIR}/page.php`, '<?php echo "fpp-tests-page-ran";');
  writeFile(`${DIR}/.git/config`, SECRET);
  writeFile(`${DIR}/.hidden.php`, `<?php echo "${SECRET}";`);
  writeFile(`${DIR}/a b.txt`, SECRET);
  writeFile(`${OTHER}/pluginInfo.json`, '{}');
  writeFile(`${OTHER}/x.php`, `<?php echo "${SECRET}";`);
  sh(`ln -s ${OTHER}/x.php ${DIR}/link.php; ln -s ${OTHER} ${DIR}/linkdir`);
});
test.afterEach(() => sh(`rm -rf ${DIR} ${OTHER}`));

test('plugin.php serves and runs only what is inside the plugin asked for', async ({ request }) => {
  const get = (how: string, path: string) =>
    request.get(`/plugin.php?plugin=${NAME}&nopage=1&${how}=${path.includes('%') ? path : encodeURIComponent(path)}`);
  // The controls.
  for (const path of ['help/ok.txt', '/help//ok.txt', './help/ok.txt', 'help\\ok.txt']) {
    expect(await (await get('file', path)).text(), path).toBe('fpp-tests-ok');
  }
  expect(await (await get('page', 'page.php')).text()).toBe('fpp-tests-page-ran');

  for (const how of ['file', 'page']) {
    for (const path of ['.git/config', '.hidden.php', `../${NAME}-other/x.php`, '..\\' + `${NAME}-other\\x.php`, 'link.php', 'linkdir/x.php',
      'a b.txt', 'help/ok.txt%00.php', '/', 'help', '.']) {
      const r = await get(how, path);
      const text = await r.text();
      expect(text, `${how}=${path}`).not.toContain(SECRET);
      expect(text, `${how}=${path}`).not.toContain('fpp-tests-ok');
      expect(r.status(), `${how}=${path}`).toBe(404);
    }
    // An array instead of a name.
    const r = await request.get(`/plugin.php?plugin=${NAME}&nopage=1&${how}[]=help/ok.txt`);
    expect(await r.text(), `${how}[]`).not.toContain('fpp-tests-ok');
  }
});

test('a plugin page loads the scripts and stylesheets in the plugin\'s js/ and css/', async ({ page }) => {
  writeFile(`${DIR}/js/one.js`, 'window.fppTestsOne = 1;');
  writeFile(`${DIR}/js/two.min.js`, 'window.fppTestsTwo = 1;');
  writeFile(`${DIR}/css/one.css`, '#fppTestsStyled { width: 123px; }');
  writeFile(`${DIR}/page.php`, '<div id="fppTestsStyled">fpp-tests</div>');
  await page.goto(`/plugin.php?plugin=${NAME}&page=page.php`);
  await expect(page.locator('#fppTestsStyled')).toHaveCSS('width', '123px');
  expect(await page.evaluate(() => [(window as any).fppTestsOne, (window as any).fppTestsTwo])).toEqual([1, 1]);
});
