import { test, expect } from './fixtures';

// POST /api/channel/output/{file} writes the request body to $settings[{file}]
// (channel_save_output, www/api/controllers/channel.php). {file} is meant to be
// one of the known output config files (universeOutputs, co-other, ...). It is
// in fact accepted for ANY defined settings key, and PUT /api/settings/{name}
// will define a new key whose value is a caller-chosen path, so the pair lets a
// request write its body to an arbitrary file and read one back -- outside the
// containment the files API enforces. See ~/FUTURE.md
// "Arbitrary file write/read via settings name + channel output API".

const ARB = 'fppTestsArbOutput';                       // a settings key that is not an output file
const ARBPATH = 'fpp-tests-arb-output.json';           // under the config directory
const ARBFULL = `/home/fpp/media/config/${ARBPATH}`;

async function cleanup(request: any) {
  // Leave no trace: empty the key and remove the file the bug may have written.
  await request.put(`/api/settings/${ARB}`, { data: Buffer.from('') });
  await request.delete(`/api/configfile/${ARBPATH}`);
}

test('the channel-output save accepts a real output file (control)', async ({ request }) => {
  // The legitimate path still works: a JSON object saved to a known output file
  // comes back from the matching GET.
  const before = await request.get('/api/channel/output/co-other').then((r) => (r.ok() ? r.text() : null));
  try {
    const r = await request.post('/api/channel/output/co-other', { data: { channelOutputs: [] } });
    expect(r.ok(), await r.text()).toBe(true);
    const back = await request.get('/api/channel/output/co-other');
    expect((await back.json()).status).toBe('OK');
  } finally {
    if (before !== null) await request.post('/api/channel/output/co-other', { data: Buffer.from(before) });
  }
});

test.fail('the channel-output save is refused for a settings key that is not an output file', async ({ request }) => {
  // Desired: only known output files may be written here. A made-up settings key
  // whose value is an unrelated config path must NOT turn into a writable target.
  // Today the save accepts it, so this assertion fails -- the test is marked
  // fail() and a control sits above it; remove fail() once channel_save_output
  // allow-lists the output files (or PutSetting refuses unknown path-valued keys).
  try {
    const set = await request.put(`/api/settings/${ARB}`, { data: Buffer.from(ARBFULL) });
    expect(set.ok()).toBe(true);
    const r = await request.post(`/api/channel/output/${ARB}`, { data: { fppTests: 'gap' } });
    expect(r.ok(), 'an arbitrary settings key should not be a writable channel-output target').toBe(false);
  } finally {
    await cleanup(request);
  }
});
