import { test, expect } from './fixtures';
import { container } from './container';
import { keepingSettings } from './privacy-helpers';
import { FakeGitHub } from './standin-http';

// The Developer settings tab as the player draws it when the Upgrade Source is
// already the user's own fork: developer-fork-branches.spec.ts has the list
// the page asks for when a fork is chosen.  GitHub is a stand-in.

test.skip(!container, 'stubs GitHub inside the run-web.sh container');

const USER = 'fpp-tests-fork';
const API = `/repos/${USER}/fpp/branches`;
const BRANCHES = [{ name: 'my-feature' }, { name: 'master' }, { name: 'v3.x' }, { commit: {} }];

const options = (html: string, id: string) => {
  const select = new RegExp(`<select[^>]*id=['"]${id}['"][\\s\\S]*?</select>`).exec(html)?.[0] ?? '';
  return [...select.matchAll(/<option value=['"]([^'"]*)['"]([^>]*)>/g)].map((m) => ({ value: m[1], selected: / selected/i.test(m[2]) }));
};

for (const token of ['fpp-tests-token', '']) {
  test(`a saved fork stays the Upgrade Source and its branches are offered, ${token ? 'with' : 'without'} a token`, async ({ request }) => {
    const gh = new FakeGitHub({ [API]: { json: BRANCHES } });
    gh.start();
    try {
      await keepingSettings(async () => {
        for (const [name, value] of [['gitHubUser', USER], ['gitHubPAT', token], ['gitRemote', USER], ['uiLevel', '3']]) {
          expect((await request.put(`/api/settings/${name}?skipBackup=1`, { data: value })).ok()).toBe(true);
        }
        const html = await (await request.get('/settings-developer.php', { timeout: 120_000 })).text();
        // Without it in the list the page chose origin and saved that instead.
        expect(options(html, 'gitRemote').filter((o) => o.selected).map((o) => o.value)).toEqual([USER]);
        // The version branches too old to run are left out.
        expect(options(html, 'gitBranch').map((o) => o.value).filter(Boolean)).toEqual(['master', 'my-feature']);
      });
      const asked = gh.requests().filter((q) => q.path.startsWith(API));
      expect(asked).toHaveLength(1);
      expect((asked[0] as any).auth).toBe(token ? `token ${token}` : '');
    } finally {
      gh.stop();
    }
  });
}
