import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, keepingFile, writeFile } from './privacy-helpers';

// xLights model groups (config/xlights-modelgroups.json) are built in fppd on
// first use, so fppd's model list has only those already used; fppd resolves
// any of them by name.  The pickers that send a model name to fppd list the
// groups as well, as the Command Editor's overlay pickers already did.
//
// Regression: b4bd4b952 (fpp, www). The playlist Video Out list (GetOptions_VideoOutput)
// and the Image entry's Pixel Overlay Model list offered only the models
// already built, so a group could not be picked there.

const GROUP = 'fpp-tests-group';

test('the Image entry offers the groups and submodels as models', async ({ page, request }) => {
  // fppd lists the groups and submodels with the models only when asked for
  // submodels=true; answered in the browser so nothing on the player changes.
  await page.route((u: URL) => u.pathname.endsWith('/api/models') && u.searchParams.get('simple') === 'true',
    (r: any) => r.fulfill({ json: new URL(r.request().url()).searchParams.get('submodels') === 'true'
      ? ['Matrix', GROUP] : ['Matrix'] }));
  const NAME = 'fpp-tests-image-groups';
  const r = await request.post(`/api/playlist/${NAME}`, {
    data: { name: NAME, version: 4, desc: '', repeat: 0, loopCount: 0, leadIn: [], leadOut: [], playlistInfo: {},
      mainPlaylist: [{ type: 'pause', enabled: 1, playOnce: 0, duration: 5 }] },
  });
  expect(r.ok(), await r.text()).toBe(true);
  try {
    await page.goto('/playlists.php');
    await page.locator('.playlistCard h3', { hasText: new RegExp(`^${NAME}$`) }).click();
    await expect(page.locator('#playlistEditor')).toHaveClass(/hasPlaylistDetailsLoaded/);
    await page.evaluate(() => { (window as any).$('#pe_type').val('image').trigger('change'); });
    const options = await page.evaluate(() => (window as any).PlaylistEntryArgScope()
      .find('select.arg_modelName option').map((_: number, o: any) => o.value).get());
    // The control: the plain model is there either way.
    expect(options).toContain('Matrix');
    expect(options).toContain(GROUP);
  } finally {
    await request.delete(`/api/playlist/${NAME}`);
  }
});

test.describe('Video Out', () => {
  test.skip(!container, 'writes a groups file and restarts fppd inside the run-web.sh container');
  test.setTimeout(180_000);

  const FILE = `${MEDIA}/config/xlights-modelgroups.json`;
  const restart = async (request: any) => {
    expect((await request.get('/api/system/fppd/restart?quick=1')).ok()).toBe(true);
    await expect.poll(async () => {
      try { return (await request.get('/api/fppd/status', { timeout: 5_000 })).ok(); } catch { return false; }
    }, { timeout: 90_000, intervals: [1000] }).toBe(true);
  };

  test('the playlist Video Out list offers the groups', async ({ request }) => {
    await keepingFile(FILE, async () => {
      try {
        writeFile(FILE, JSON.stringify({ source: 'xlights', version: 1, modelgroups: [{
          Name: GROUP, DisplayName: GROUP, Type: 'Sub', SubType: 'channelgrid', IsGroup: true,
          ChannelCountPerNode: 3, Width: 2, Height: 1, Orientation: 'horizontal', StartCorner: 'TL',
          StringCount: 1, StrandsPerString: 1, MemberCount: 1, Grid: '1,4' }] }));
        // fppd reads the groups file once, so it is restarted to see this one.
        await restart(request);
        // The control: fppd knows the group but has not built it.
        const groups = await (await request.get('/api/models?groups=true')).json();
        expect(groups.map((g: any) => g.Name)).toContain(GROUP);
        const built = await (await request.get('/api/models?simple=true')).json();
        expect(built).not.toContain(GROUP);

        const outs = await (await request.get('/api/options/PlaylistVideoOutput')).json();
        expect(Object.keys(outs)).toContain(GROUP);
        expect(outs[GROUP]).toBe(GROUP);
      } finally {
        await request.put('/api/settings/restartFlag', { data: '0' });
      }
    });
    // fppd is left running with the groups file it had before.
    await restart(request);
  });
});
