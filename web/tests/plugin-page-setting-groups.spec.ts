import { test, expect } from './fixtures';
import type { APIRequestContext, Page } from '@playwright/test';
import { container } from './container';
import { CONFIG, PLUGINS, sh, writeFile } from './plugin-backfill';
import { php } from './privacy-helpers';

// The setting widgets a plugin's page gets from FPP (www/common.php) for the
// settings and groups its settings.json describes: a whole group with text
// around it, settings that show or hide others, option lists from a command
// or a URL, and the text box with a Save button.  (Single text, datalist and
// multi-select settings: plugin-settings-json and plugin-multiselect-setting.)

test.skip(!container, 'seeds a plugin inside the run-web.sh container');

const NAME = 'fpp-tests-groups';
const PAGE = `/plugin.php?plugin=${NAME}&page=page.php`;
const text = (name: string, extra: Record<string, unknown> = {}) => [name, { name, description: `About ${name}`, type: 'text', ...extra }];

function seed(page: string, saved = '') {
  writeFile(`${PLUGINS}/${NAME}/pluginInfo.json`, JSON.stringify({ name: NAME, repoName: NAME, versions: [] }));
  writeFile(`${PLUGINS}/${NAME}/list.json`, JSON.stringify([{ id: 'one' }, { id: 'two' }]));
  writeFile(`${PLUGINS}/${NAME}/map.json`, JSON.stringify({ Alpha: 'a', Beta: 'b' }));
  const from = (f: string) => `plugin.php?plugin=${NAME}&file=${f}&nopage=1`;
  writeFile(`${PLUGINS}/${NAME}/settings.json`, JSON.stringify({
    settingGroups: {
      ftMain: { description: 'Main settings', settings: ['ftMode', 'ftSpeed', 'ftColour', 'ftOn', 'ftOnNote', 'ftPick'] },
      ftLists: { description: 'Lists', settings: ['ftCommand', 'ftUrl', 'ftUrlMap', 'ftGone'] },
    },
    settings: Object.fromEntries([
      ['ftMode', { name: 'ftMode', description: 'Mode', type: 'select', default: 'plain', options: { Plain: 'plain', Fancy: 'fancy' }, children: { fancy: ['ftSpeed', 'ftColour'] } }],
      text('ftSpeed'), text('ftColour'),
      ['ftOn', { name: 'ftOn', description: 'On', type: 'checkbox', default: '0', children: { 1: ['ftOnNote'] } }],
      text('ftOnNote'),
      ['ftPick', { name: 'ftPick', description: 'Pick', type: 'checkbox', onChange: 'ftPicked' }],
      ['ftCommand', { name: 'ftCommand', description: 'Command', type: 'select', default: 'k2', optionsCommand: "printf 'First,k1\\nSecond,k2\\nplain\\n'" }],
      ['ftUrl', { name: 'ftUrl', description: 'Url', type: 'select', optionsURL: from('list.json'), optionsKey: 'id', optionCanBeBlank: true }],
      ['ftUrlMap', { name: 'ftUrlMap', description: 'Map', type: 'select', optionsURL: from('map.json'), optionCanBeBlank: true }],
      ['ftGone', { name: 'ftGone', description: 'Gone', type: 'select', default: 'new', options: { Other: 'other', New: 'new' } }],
    ] as [string, unknown][]),
  }));
  writeFile(`${PLUGINS}/${NAME}/page.php`, page);
  writeFile(`${CONFIG}/plugin.${NAME}`, saved);
}
test.afterEach(() => sh(`rm -rf ${PLUGINS}/${NAME} ${CONFIG}/plugin.${NAME}`));

const saved = async (request: APIRequestContext, key: string) =>
  (await (await request.get(`/api/plugin/${NAME}/settings/${key}`)).json())[key];
const values = (page: Page, id: string) =>
  page.locator(`#${id} option`).evaluateAll((os) => os.map((o) => [o.textContent, (o as HTMLOptionElement).value]));

test("a plugin's group of settings is drawn with the text around it, and a setting shows and hides the ones under it", async ({ page, request }) => {
  seed(`<script>var ftPicks = 0; function ftPicked() { ftPicks++; }</script>
<?php PrintPluginSettingGroup('${NAME}', 'ftMain', '<div class=row>fpp-tests after</div>', '<div class=row>fpp-tests before</div>'); ?>\n`, 'ftMode = "plain"\n');
  await page.goto(PAGE);
  await expect(page.locator('h2', { hasText: 'Main settings' })).toBeVisible();
  const group = page.locator('.settingsGroupTable');
  await expect(group).toContainText(/fpp-tests before[\s\S]*Mode[\s\S]*fpp-tests after/);
  const row = (id: string) => page.locator(`#${id}Row`);
  await expect(row('ftMode')).toBeVisible();
  for (const hidden of ['ftSpeed', 'ftColour', 'ftOnNote']) await expect(row(hidden), hidden).toBeHidden();

  await page.locator('#ftMode').selectOption('fancy');
  await expect(row('ftSpeed')).toBeVisible();
  await expect(row('ftColour')).toBeVisible();
  await expect.poll(() => saved(request, 'ftMode')).toBe('fancy');
  await page.locator('#ftOn').check();
  await expect(row('ftOnNote')).toBeVisible();
  await expect.poll(() => saved(request, 'ftOn')).toBe('1');
  // A setting's own onChange runs instead of the save.
  await page.locator('#ftPick').check();
  expect(await page.evaluate('ftPicks')).toBe(1);

  // As saved, on the next visit; and back.
  await page.reload();
  await expect(row('ftSpeed')).toBeVisible();
  await expect(row('ftOnNote')).toBeVisible();
  await page.locator('#ftMode').selectOption('plain');
  await expect(row('ftSpeed')).toBeHidden();
});

test("a plugin setting's choices come from its command or its URL, and a saved choice that is gone is replaced", async ({ page, request }) => {
  seed(`<?php PrintPluginSettingGroupTable('${NAME}', 'ftLists', 'fpp-tests after', 'fpp-tests before'); ?>\n`, 'ftGone = "old"\n');
  await page.goto(PAGE);
  await expect(page.locator('.ftListsSettingsTable')).toContainText('fpp-tests before');
  expect(await values(page, 'ftCommand')).toEqual([['First', 'k1'], ['Second', 'k2'], ['plain', 'plain']]);
  await expect(page.locator('#ftCommand')).toHaveValue('k2');
  expect(await values(page, 'ftUrl')).toEqual([['', ''], ['one', 'one'], ['two', 'two']]);
  expect(await values(page, 'ftUrlMap')).toEqual([['', ''], ['Alpha', 'a'], ['Beta', 'b']]);
  // Shown as the default, and saved so: fppd and the page agree.
  await expect(page.locator('#ftGone')).toHaveValue('new');
  await expect.poll(() => saved(request, 'ftGone')).toBe('new');
});

test('a plugin page naming a group or a setting that is not there says which', async ({ page }) => {
  seed(`<?php PrintPluginSettingGroup('${NAME}', 'ftNoGroup'); PrintPluginSetting('${NAME}', 'ftNoSetting'); ?>\n<p id="ftEnd">end</p>\n`);
  await page.goto(PAGE);
  await expect(page.locator('body')).toContainText('ERROR: Invalid Setting Group: ftNoGroup');
  await expect(page.locator('body')).toContainText('Invalid Setting: ftNoSetting');
  await expect(page.locator('#ftEnd')).toBeVisible();
});

test("a plugin's text box is saved by its Save button, and its password box shows the password when asked", async ({ page, request }) => {
  seed(`<script>function ftSaved() { document.getElementById('ftEnd').textContent = 'saved'; }</script>
<?php PrintSettingText('ftTitle', 0, 0, 32, 32, '${NAME}', 'fallback "quoted"'); PrintSettingSave('Title', 'ftTitle', 0, 0, '${NAME}', 'ftSaved');
PrintSettingText('ftOther', 0, 0, 32, 32, '${NAME}', ''); PrintSettingPasswordSaved('ftKey', 0, 0, 32, 32, '${NAME}'); ?><p id="ftEnd">end</p>\n`, 'ftKey = "s3cret"\nftOther = "kept"\n');
  await page.goto(PAGE);
  await expect(page.locator('#ftTitle')).toHaveValue('fallback "quoted"');
  await expect(page.locator('#ftOther')).toHaveValue('kept');
  await page.locator('#ftTitle').fill('My show');
  expect(await saved(request, 'ftTitle'), 'saved before Save was pressed').toBeFalsy();
  await page.locator('#saveftTitle').click();
  await expect(page.locator('#ftEnd')).toHaveText('saved');
  expect(await saved(request, 'ftTitle')).toBe('My show');

  const key = page.locator('#ftKey');
  await expect(key).toHaveAttribute('type', 'password');
  await page.locator('#ftKey_showHideButton').click();
  await expect(key).toHaveAttribute('type', 'text');
  await expect(key).toHaveValue('s3cret');
  await page.locator('#ftKey_showHideButton').click();
  await expect(key).toHaveAttribute('type', 'password');
});

test('a setting is left out where its cape hides it, its platform excludes it or a file it needs is not there', () => {
  const out = JSON.parse(php(`
$settings['uiLevel'] = 3; $settings['Platform'] = 'fpp-tests board'; $settings['Variant'] = 'v2';
$settings['cape-info'] = array('hide' => array('settings' => array('hidden')));
$has = function ($s) { return ShouldPrintSetting($s + array('name' => 'x')); };
$r = array();
$r['plain'] = $has(array());
$r['cape'] = $has(array('name' => 'hidden'));
$r['variant'] = $has(array('variants' => array('fpp-tests board' => array('v2'))));
$r['otherVariant'] = $has(array('variants' => array('fpp-tests board' => array('v1'))));
$r['notVariant'] = $has(array('variants' => array('fpp-tests board' => array('!v2'))));
$r['allVariants'] = $has(array('variants' => array('fpp-tests board' => array('ALL'))));
$r['file'] = $has(array('checkFile' => array('/etc/passwd')));
$r['noFile'] = $has(array('checkFile' => array('/fpp-tests-missing')));
$r['notFile'] = $has(array('checkFile' => array('!/fpp-tests-missing')));
$r['notThisFile'] = $has(array('checkFile' => array('!/etc/passwd')));
$settings['showAllOptions'] = 1;
$r['capeShowAll'] = $has(array('name' => 'hidden'));
echo json_encode($r);`));
  expect(out).toEqual({
    plain: true, cape: false, variant: true, otherVariant: false, notVariant: false, allVariants: true,
    file: true, noFile: false, notFile: true, notThisFile: false, capeShowAll: true,
  });
});
