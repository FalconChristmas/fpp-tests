import { test, expect } from './fixtures';
import type { Locator, Page } from '@playwright/test';
import { container, inPlayer } from './container';
import { LOCAL, fppStatus, fppSystem, openMultiSyncPage, systemRow } from './multisync-page';

// Headings, warnings and tabs whose text could not be read, in one theme or
// in both (FPP issue 3467).  Each test names its commit and says what was
// drawn.  A text's contrast with what is behind it is 1 when it can't be seen,
// and 4.5 is the usual least for text of this size.

// A table may draw its rows again just as one is measured, and an element that
// is no longer in the page has no colours: `read` gives null for it, and is
// asked again.
async function measured(read: () => Promise<number | null>): Promise<number> {
  let value = null as number | null;
  await expect(async () => { value = await read(); expect(value).not.toBeNull(); }).toPass({ timeout: 10_000 });
  return value!;
}

// The contrast of an element's text as drawn, with the see-through layers
// behind it.
async function contrast(l: Locator): Promise<number> {
  await expect(l).toBeVisible();
  return measured(() => l.evaluate((el) => {
    if (!el.isConnected) return null;
    // A colour fades to a new one after the theme or the hover changes.
    for (let e: Element | null = el; e; e = e.parentElement) for (const a of e.getAnimations()) a.finish();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const c = canvas.getContext('2d', { willReadFrequently: true })!;
    const chain: Element[] = [];
    for (let e: Element | null = el; e; e = e.parentElement) chain.unshift(e);
    c.fillStyle = '#fff';
    c.fillRect(0, 0, 1, 1);
    const lum = () => {
      const [r, g, b] = [...c.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const paint = (colour: string) => { c.fillStyle = colour; c.fillRect(0, 0, 1, 1); };
    for (const e of chain) paint(getComputedStyle(e).backgroundColor);
    const behind = lum();
    paint(getComputedStyle(el).color);
    const [hi, lo] = [lum(), behind].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  }));
}
async function readable(l: Locator, least = 4.5) {
  expect.soft(await contrast(l), `contrast of ${l}`).toBeGreaterThanOrEqual(least);
}

// How far one of red, green and blue stands out from the other two.
const tint = (l: Locator, of: 0 | 1 | 2) => measured(() => l.evaluate((el, i) => {
  if (!el.isConnected) return null;
  const c = getComputedStyle(el).color.match(/[\d.]+/g)!.map(Number);
  return c[i] - Math.max(...c.slice(0, 3).filter((_, j) => j !== i));
}, of));

async function open(page: Page, url: string, colorScheme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme });
  await page.goto(url);
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', colorScheme);
}

// The status page as served, with no status after it: the next one would hide
// the notice, and disable the buttons, that the test shows.
async function openStill(page: Page, colorScheme: 'light' | 'dark') {
  await page.routeWebSocket('**/fppdws', () => {});
  await page.route('**/api/system/status**', (route) => route.abort());
  await page.route('**/api/fppd/status**', (route) => route.abort());
  await open(page, '/index.php', colorScheme);
}

for (const theme of ['light', 'dark'] as const) {
  test.describe(`${theme} theme`, () => {
    test('the Effects page shows the headings of its library', async ({ page }) => {
      // Regression: 05dd0e45cc.  The sort arrow was a mask on the heading
      // itself, which cut the heading's own text away: only the arrows were drawn.
      await open(page, '/effects.php', theme);
      // Sorted by name as it opens, and the other way round after a click.
      for (const [field, sorted] of [['name', 'asc'], ['type', 'both'], ['name', 'desc']]) {
        const heading = page.locator(`#tblEffectLibrary thead th[data-field="${field}"] .th-inner`);
        await expect(heading).toBeVisible();
        if (sorted === 'desc') await heading.click();
        await expect(heading).toHaveClass(new RegExp(`\\b${sorted}\\b`));
        const drawn = await heading.screenshot();
        await heading.evaluate((h) => h.style.setProperty('color', 'transparent', 'important'));
        expect.soft((await heading.screenshot()).equals(drawn), `the text of "${field}" (${sorted}) makes no difference to what is drawn`).toBe(false);
        await heading.evaluate((h) => h.style.removeProperty('color'));
      }
    });

    test('the restart notice and its button can be read', async ({ page }) => {
      // Regression: ebad355233.  White on pale orange: 1.7.
      await openStill(page, theme);
      await page.evaluate(() => {
        (window as any).settings.restartFlag = 1;
        (window as any).CheckRestartRebootFlags();
      });
      await readable(page.locator('#restartFlag span').first());
      await readable(page.locator('#restartFlag button[name=btnRestartFPPD]'));
    });

    test('Stop After Loop and the yellow messages can be read', async ({ page }) => {
      // Regression: ebad355233.  White on yellow: 1.6.
      await openStill(page, theme);
      await page.evaluate(() => {
        (window as any).$('.btn-detract').removeClass('disableButtons').prop('disabled', false).first().attr('id', 'fpp-tests-stop');
        (window as any).$.jGrowl('fpp-tests message', { themeState: 'detract', sticky: true });
      });
      await readable(page.locator('#fpp-tests-stop'));
      await readable(page.locator('.jGrowl-message', { hasText: 'fpp-tests message' }));
    });

    test('the chosen interface tab keeps its name under the mouse', async ({ page }) => {
      // Regression: 5a6fbec7f4.  White on white in the light theme, also after
      // a tap.
      await open(page, '/networkconfig.php', theme);
      const tab = page.locator('#interfaceTabs .nav-link.active');
      await expect(tab).toBeVisible();
      await tab.hover();
      await readable(tab);
      // The red pill above it stays white on red.
      const pill = page.locator('#interface-settings-tab');
      await pill.hover();
      expect(await pill.evaluate((p) => { p.getAnimations().forEach((a) => a.finish()); return getComputedStyle(p).color; })).toBe('rgb(255, 255, 255)');
    });

    test('the chosen tab on Plugins keeps its name under the mouse', async ({ page }) => {
      // Regression: 5a6fbec7f4.  White on white in the light theme.
      await open(page, '/plugins.php', theme);
      const tab = page.locator('#pluginTopTabs .nav-link.active');
      await expect(tab).toBeVisible();
      await tab.hover();
      await readable(tab);
    });

    test('the name of the chosen panel matrix can be read', async ({ page }) => {
      // Regression: 5a6fbec7f4.  Always blue: 1.8 on the dark theme.
      await open(page, '/channeloutputs.php', theme);
      // Shown here whatever outputs this player has.
      await page.evaluate(() => {
        const tabs = document.getElementById('panelTabs')!;
        (window as any).$(tabs).parents('.tab-pane').addClass('show active').siblings('.tab-pane').removeClass('show active');
        (window as any).$('#matrixPanelTab1').show();
      });
      await readable(page.locator('#matrixPanelTab1 .nav-link.active'));
    });

    test('the headings on the Network page can be read', async ({ page }) => {
      // Regression: 0f6af2fe43.  Pale orange, green and blue: 2.7 to 3.1 on
      // light, 3.5 to 4 on dark.
      await open(page, '/networkconfig.php', theme);
      await readable(page.locator('.interface-subsection:visible').first());
      await readable(page.locator('.utilities-subsection').first());
      await page.locator('#tab-global-network-tab').click();
      await readable(page.locator('.network-subsection', { hasText: 'Host Configuration' }));
    });

    test('the warnings on the Network page can be read', async ({ page }) => {
      // Regression: d9f5a3010c.  The host name warning was pure red (2.9 on
      // dark), "Warning:" under Tethering yellow (1.6 on light).
      await open(page, '/networkconfig.php', theme);
      await page.locator('#tab-global-network-tab').click();
      await readable(page.locator('.global-network-section .warning-text b').first());
      await page.locator('#tab-tethering-tab').click();
      await readable(page.locator('.tethering-section .callout-warning h4'));
    });

    test('the warnings and the version on the MultiSync page can be read', async ({ page }) => {
      // Regression: d9f5a3010c.  Pure red: 2.9 on dark, 3.4 on light; a commit
      // that is up to date was green at 2.5 and 3.8.
      await page.emulateMedia({ colorScheme: theme });
      await openMultiSyncPage(page, {
        systems: [fppSystem(LOCAL, 'fpp-tests-here'), fppSystem('192.0.2.14', 'fpp-tests-behind')],
        status: (ips) => Object.fromEntries(ips.map((ip) => [ip, fppStatus({ warnings: ['fpp-tests made up warning'] },
          ip === LOCAL ? {} : { LocalGitVersion: 'ccc3333' })])),
      });
      await expect(page.locator('html')).toHaveAttribute('data-bs-theme', theme);
      const warning = page.locator('#fppSystems .warning-text', { hasText: 'fpp-tests made up warning' }).first();
      const commit = page.locator('#fppSystems [id$=_localgitvers] .fw-bold', { hasText: 'aaa1111' }).first();
      const behind = page.locator('#fppSystems [id$=_localgitvers] .fw-bold', { hasText: 'ccc3333' }).first();
      await readable(warning);
      await readable(commit);
      await readable(behind);
      // Dark enough to read, but not so dark that red and green look black.
      expect.soft(await tint(warning, 0), 'the warning is red').toBeGreaterThan(80);
      expect.soft(await tint(commit, 1), 'the commit that is up to date is green').toBeGreaterThan(40);
      expect.soft(await tint(behind, 0), 'the commit with an update waiting is red').toBeGreaterThan(80);
    });

    test('the warnings and the version can be read on a MultiSync row in the colour of its system', async ({ page }) => {
      // Regression: d9f5a3010c.  A system with a Header Background Color has
      // its row in it, in both themes: red on FireBrick was 1.5, green on
      // Blue 1.9 and on Gold 3.2.
      const colours = { Navy: '000080', Black: '000000', Blue: '0000FF', FireBrick: 'B22222', Gold: 'FFD700', Gray: '808080', LightYellow: 'FFFFE0' };
      const rows = Object.entries(colours).flatMap(([name, colour], i) => [
        { ip: `192.0.2.${100 + i}`, name, colour, commit: 'aaa1111' }, { ip: `192.0.2.${120 + i}`, name, colour, commit: 'ccc3333' }]);
      await page.emulateMedia({ colorScheme: theme });
      await openMultiSyncPage(page, {
        systems: rows.map((r) => fppSystem(r.ip, `fpp-tests-${r.name}-${r.commit}`)),
        status: (ips) => Object.fromEntries(rows.filter((r) => ips.includes(r.ip)).map((r) => [r.ip,
          fppStatus({ rebootFlag: 1, restartFlag: 1 }, { backgroundColor: r.colour, LocalGitVersion: r.commit })])),
      });
      await expect(page.locator('html')).toHaveAttribute('data-bs-theme', theme);
      for (const r of rows) {
        const row = systemRow(page, r.ip);
        // The row still has the system's colour.
        await expect(row).toHaveCSS('background-color', `rgb(${r.colour.match(/../g)!.map((h) => parseInt(h, 16)).join(', ')})`);
        await readable(row.locator('[id$=_localgitvers] .fw-bold', { hasText: r.commit }));
        await readable(row.locator('.warning-text', { hasText: 'Device Reboot Required' }));
        await readable(row.locator('.warning-text', { hasText: 'FPPD Restart Required' }));
      }
    });

    test('the warning sign of a playlist entry can be seen on its row', async ({ page, request }) => {
      // Regression: d9f5a3010c.  Yellow on the pale yellow of a row with a
      // warning: 1.5 on light.
      const name = 'fpp-tests-readable';
      const r = await request.post(`/api/playlist/${name}`, { data: { name, version: 4, desc: '', repeat: 0, loopCount: 0,
        leadIn: [], leadOut: [], playlistInfo: {},
        mainPlaylist: [{ type: 'sequence', enabled: 1, playOnce: 0, sequenceName: 'fpp-tests-gone.fseq' }] } });
      expect(r.ok(), await r.text()).toBe(true);
      try {
        await open(page, `/playlists.php?playlist=${name}`, theme);
        await readable(page.locator('#tblPlaylistMainPlaylist .playlistEntryWarningIcon'));
      } finally {
        await request.delete(`/api/playlist/${name}`);
      }
    });
  });
}

test.describe('Cape Info', () => {
  test.skip(!container, 'gives the run-web.sh container a cape');
  const INFO = '/home/fpp/media/tmp/cape-info.json';
  let kept: string | null = null;
  const write = (content: string) => inPlayer('sh', '-c', 'mkdir -p "$(dirname "$1")" && printf "%s" "$2" > "$1"', 'sh', INFO, content);
  test.beforeEach(() => {
    const out = inPlayer('sh', '-c', `if [ -e ${INFO} ]; then echo yes; cat ${INFO}; else echo no; fi`);
    kept = out.startsWith('yes\n') ? out.slice(4) : null;
  });
  test.afterEach(() => { if (kept === null) inPlayer('rm', '-f', INFO); else write(kept); });

  test('a link in the description shows as its text, and any other markup as typed, all of it on a phone', async ({ page }) => {
    // Regression: 8d61100ed0.  The description of the unknown cape FPP ships
    // holds a link, which was printed as HTML source; on a phone its address
    // was wider than the page's box, whose end can't be scrolled to.
    write(JSON.stringify({ id: 'fpp-tests', name: 'fpp-tests cape', version: '1.0', provides: ['strings'],
      description: "Ask on the <a href='https://forum.example/a_long_address_without_a_break/index.php'>made up</a> forums. "
        + 'Up to <b>5</b> A at <12 V. fpp-tests_a_name_without_a_space_that_is_wider_than_a_phone_on_its_own.' }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/cape-info.php');
    const description = page.locator('#eeprom-about td', { hasText: 'Ask on the' });
    await expect(description).toContainText('Ask on the made up forums. Up to <b>5</b> A at <12 V.');
    const right = await description.evaluate((d) => d.getBoundingClientRect().right);
    expect(right, `the text ends at ${Math.round(right)} on a 390px screen`).toBeLessThanOrEqual(390);
  });
});
