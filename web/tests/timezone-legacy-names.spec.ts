import { test, expect } from './fixtures';
import type { APIRequestContext } from '@playwright/test';
import { container, inPlayer } from './container';
import { keepingFile } from './privacy-helpers';
import { setSettingInFile, snapshotSettings } from './settings-file';

// The old zone names tzdata-legacy installs (US/Eastern beside
// America/New_York, Asia/Calcutta beside Asia/Kolkata): the Time Zone list
// (api/settings/TimeZone/options) leaves them out unless the player is already
// set to one, and the location lookup (api/geoip) answers with the name they
// link to, so a new setting does not depend on the package staying installed
// (an FPP OS upgrade to an image built without it deletes its files).
// Main tzdata's own links (Europe/Bratislava -> Europe/Prague) are current
// names and are left alone.
//
// The package is stood in for: dpkg's file list for it, naming one old name,
// and that name's file, a link like the package's own.
//
// Regression: fa91b88fe ("fix(timezone): new settings use current zone names,
// and the Time Zone list hides the old ones").

test.skip(!container, 'writes dpkg and zoneinfo files inside the run-web.sh container');

const LIST = '/var/lib/dpkg/info/tzdata-legacy.list';
const OLD = 'Asia/Calcutta';
const OLD_FILE = `/usr/share/zoneinfo/${OLD}`;

async function withLegacyPackage(fn: () => Promise<void>) {
  await keepingFile(LIST, () => keepingFile(OLD_FILE, async () => {
    inPlayer('sh', '-c', `printf '/.\\n/usr/share/zoneinfo\\n/usr/share/zoneinfo/Asia\\n${OLD_FILE}\\n' > ${LIST}`
      + ` && { [ -e ${OLD_FILE} ] || ln -s ../Asia/Kolkata ${OLD_FILE}; }`);
    await fn();
  }));
}

async function zoneList(request: APIRequestContext): Promise<string[]> {
  return (await request.get('/api/settings/TimeZone/options')).json();
}

test('the Time Zone list leaves out the old names tzdata-legacy installs', async ({ request }) => {
  const restore = snapshotSettings();
  try {
    setSettingInFile('TimeZone', 'America/New_York');
    await withLegacyPackage(async () => {
      const zones = await zoneList(request);
      expect(zones).toContain('Asia/Kolkata');
      expect(zones).toContain('Europe/Bratislava');
      expect(zones).not.toContain(OLD);
    });
  } finally {
    restore();
  }
});

test('the Time Zone list keeps an old name the player is set to', async ({ request }) => {
  const restore = snapshotSettings();
  try {
    setSettingInFile('TimeZone', OLD);
    await withLegacyPackage(async () => {
      expect(await zoneList(request)).toContain(OLD);
    });
  } finally {
    restore();
  }
});

test('the location lookup answers an old name with the zone it links to, even when its file exists', async ({ request }) => {
  await withLegacyPackage(async () => {
    const r = await (await request.get(`/api/geoip?nolookup=1&country=IN&timezone=${OLD}`)).json();
    expect(r.timezone).toBe('Asia/Kolkata');
  });
});

test("the location lookup leaves main tzdata's own links alone", async ({ request }) => {
  // Europe/Bratislava links to Europe/Prague in tzdata.zi, but it is a current
  // name, in the Time Zone list, and has its own row in zone.tab.
  await withLegacyPackage(async () => {
    const r = await (await request.get('/api/geoip?nolookup=1&country=SK&timezone=Europe/Bratislava')).json();
    expect(r.timezone).toBe('Europe/Bratislava');
  });
});
