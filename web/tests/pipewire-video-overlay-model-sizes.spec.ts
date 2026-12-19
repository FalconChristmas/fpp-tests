import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, keepingFile } from './privacy-helpers';

// The Video Output Group editor (pipewire-video.php) lists each overlay model
// as "Name (WxH)", from GET /api/pipewire/video/connectors.  Its sizes are
// the ones fppd gives in /api/overlays/models.
//
// Regression: 56da6200a (issue 3282).  The connectors endpoint read Width and
// Height, but fppd gives every model's size as width/height (Width/Height
// appears only where a model's config sets it), so a Channel model -- every
// model made from an output -- was listed as "(0x0)".

test.skip(!container, 'rewrites the models file inside the run-web.sh container');

const FILE = `${MEDIA}/config/model-overlays.json`;
const NAME = 'fpp-tests-video-group-size';
// 4 strings of 5 pixels: 5 wide, 4 high.
const MODEL = {
  Name: NAME, Type: 'Channel', ChannelCount: 60, StartChannel: 1, ChannelCountPerNode: 3,
  StringCount: 4, StrandsPerString: 1, Orientation: 'horizontal', StartCorner: 'TL',
};
const listed = async (request: any) =>
  ((await (await request.get('/api/models')).json()) as any[]).map((m) => m.Name).sort();
const autoCreate = async (request: any) =>
  Boolean((await (await request.get('/api/overlays/settings')).json()).autoCreate);

test('the video group editor gets each overlay model\'s real size', async ({ request }) => {
  const before = await listed(request);
  const auto = await autoCreate(request);
  await keepingFile(FILE, async () => {
    try {
      const r = await request.post('/api/models', { data: { models: [MODEL] } });
      expect(r.ok(), await r.text()).toBe(true);

      const fppd = ((await (await request.get('/api/overlays/models')).json()) as any[])
        .find((m) => m.Name === NAME);
      expect(fppd, 'fppd lists the saved model').toBeTruthy();
      expect([fppd.width, fppd.height], 'fppd\'s size for 4 strings of 5').toEqual([5, 4]);

      const targets = await request.get('/api/pipewire/video/connectors');
      expect(targets.ok(), await targets.text()).toBe(true);
      const listedThere = ((await targets.json()).overlayModels as any[]).find((m) => m.name === NAME);
      expect(listedThere, 'the editor lists the model').toBeTruthy();
      expect([listedThere.width, listedThere.height], 'the editor\'s size for the model').toEqual([5, 4]);
    } finally {
      await request.post('/api/models', { data: { autoCreate: auto, models: [] } });
      await request.put('/api/settings/restartFlag', { data: '0' });
    }
  });
  await expect.poll(() => listed(request), { message: 'the restored models loaded again' }).toEqual(before);
});
