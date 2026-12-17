import { test, expect } from './fixtures';
import { container } from './container';
import { MEDIA, keepingFile } from './privacy-helpers';

// Saving the Pixel Overlay Models (POST /api/models) loads them in the
// running fppd before it answers, and asks for no restart.  Only a change to
// autoCreate still does: the outputs make those models when fppd starts.
//
// Feature: 94bf94c61 ("Overlays: reload model files without restarting
// fppd"), which replaced b93a077df ("Set the restart flag if overlay models
// change instead of trying to reload").

test.skip(!container, 'rewrites the models file inside the run-web.sh container');

const FILE = `${MEDIA}/config/model-overlays.json`;
const NAME = 'fpp-tests-restart-flag';
const MODEL = {
  Name: NAME, Type: 'Channel', ChannelCount: 30, StartChannel: 1, ChannelCountPerNode: 3,
  StringCount: 1, StrandsPerString: 1, Orientation: 'horizontal', StartCorner: 'TL',
};
const restartFlag = async (request: any) =>
  String((await (await request.get('/api/settings/restartFlag')).json()).value ?? '0');
const listed = async (request: any) =>
  ((await (await request.get('/api/models')).json()) as any[]).map((m) => m.Name).sort();
const autoCreate = async (request: any) =>
  Boolean((await (await request.get('/api/overlays/settings')).json()).autoCreate);

// Run fn with the models file kept, and wait for fppd to have loaded the
// restored file again: later tests share the player.
async function keepingModels(request: any, fn: () => Promise<void>) {
  const before = await listed(request);
  const auto = await autoCreate(request);
  await keepingFile(FILE, async () => {
    try {
      await request.put('/api/settings/restartFlag', { data: '0' });
      await fn();
    } finally {
      // A file with no autoCreate in it leaves fppd's as it is, so the
      // restored file alone may not put it back.
      await request.post('/api/models', { data: { autoCreate: auto, models: [] } });
      await request.put('/api/settings/restartFlag', { data: '0' });
    }
  });
  await expect.poll(() => listed(request), { message: 'the restored models loaded again' }).toEqual(before);
}

test('saving the models loads them in the running fppd and asks for no restart', async ({ request }) => {
  await keepingModels(request, async () => {
    expect(await listed(request)).not.toContain(NAME);

    const r = await request.post('/api/models', { data: { models: [MODEL] } });
    expect(r.ok(), await r.text()).toBe(true);

    expect(await listed(request), 'the saved model is live when the save answers').toContain(NAME);
    expect(await restartFlag(request), 'the restart flag after a models save').toBe('0');
  });
});

test('changing "Create Overlays Automatically From Outputs" asks for an fppd restart', async ({ request }) => {
  await keepingModels(request, async () => {
    const was = await autoCreate(request);
    const r = await request.post('/api/models', { data: { autoCreate: !was, models: [MODEL] } });
    expect(r.ok(), await r.text()).toBe(true);
    expect(await restartFlag(request), 'the restart flag after autoCreate changed').toBe('1');
  });
});
