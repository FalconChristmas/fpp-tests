import { test, expect } from './fixtures';

// GET /api/testmode while an Output Specific test with a long config runs.
// Regression: fpp acb4b9c2a.  It asked fppd over the command socket, whose
// reply is capped at 1500 bytes; an Output Specific test carries its
// output's whole config, so a PWM cape's test came back cut off, decoded to
// null, and every page read test mode as off while it ran.

test.afterEach(async ({ request }) => {
  await request.post('/api/command', { data: { command: 'Test Stop', args: [] } });
});

test('GET /api/testmode reads a running test whose config is over 1500 bytes', async ({ request }) => {
  // A config as long as a PWM board's: 32 ports of settings.
  const ports = Array.from({ length: 32 }, (_, i) => ({
    port: i, description: `fpp-tests port ${i}`, min: 1000, max: 2000, center: 1500, reverse: 0,
  }));
  const config = { ports };
  expect(JSON.stringify(config).length).toBeGreaterThan(1500);
  const r = await request.post('/api/command', {
    data: { command: 'Test Start', args: ['1000', 'Output Specific', '--ALL--', '1', JSON.stringify(config)] },
  });
  expect(r.ok()).toBe(true);

  const tm = await (await request.get('/api/testmode')).json();
  expect(tm, 'test mode read as off while the test runs').not.toBeNull();
  expect(tm.enabled).toBe(1);
  expect(tm.mode).toBe('Outputs');
  expect(tm.config?.ports?.length, 'the config came back cut short').toBe(32);
});
