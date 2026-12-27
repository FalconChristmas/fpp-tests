import { test, expect } from './fixtures';
import { container, inPlayer } from './container';
import { MEDIA, setSettingInFile, snapshotSettings } from './settings-file';
import { answerUpdateCheck } from './standin-http';

// The ChangeLog page, which lists the commits of the player's own git
// checkout.  The player has none, so one is made for the test with three
// commits by two authors, and taken away after.

test.skip(!container, 'makes a git checkout in the run-web.sh container');

const COMMITS = [
  ['fpp-tests: first change, about outputs', 'Alice Example'],
  ['fpp-tests: second change, about playlists', 'Bob Example'],
  ['fpp-tests: third change, about outputs again', 'Alice Example'],
];

test.beforeEach(() => {
  const script = COMMITS.map(([msg, who], i) =>
    `GIT_COMMITTER_DATE=@${1790000000 + i * 60} GIT_AUTHOR_DATE=@${1790000000 + i * 60} ` +
    `git -c user.name='${who}' -c user.email=t@t commit -q --allow-empty -m '${msg}'`).join('\n');
  inPlayer('sh', '-c', `set -e; rm -rf /tmp/fpp-tests-git; git init -q -b fpp-tests /tmp/fpp-tests-git; cd /tmp/fpp-tests-git
    ${script}
    mv .git /opt/fpp/.git; cd /; rm -rf /tmp/fpp-tests-git /tmp/cache_local_git_* /tmp/cache_*changelog*`);
});

test.afterEach(() => inPlayer('sh', '-c', 'rm -rf /opt/fpp/.git /tmp/cache_local_git_* /tmp/cache_*changelog*'));

test('the ChangeLog lists the commits, filters them, and keeps its limit sane', async ({ page }) => {
  // Feature: d4e1157f7 ("Redesign changelog as a commit list with revert
  // modal").  The page was a table with no filter, and a limit of 0 or less
  // went into "head -<limit>" as it was.
  // Also f1886b5aa: ?limit= lists more (or fewer) commits than the default 200.
  const shas = inPlayer('git', '--git-dir=/opt/fpp/.git', 'log', '--format=%h').trim().split('\n');
  await page.goto('/changelog.php');
  const rows = page.locator('#commitList .fpp-commit');
  await expect(rows).toHaveCount(3);
  // Newest first, as git log has them.
  await expect(rows.first().locator('.fpp-commit__subject')).toHaveText(COMMITS[2][0]);
  await expect(rows.first()).toHaveAttribute('data-sha', new RegExp(`^${shas[0]}`));
  const filter = async (q: string) => {
    await page.locator('#commitFilter').fill(q);
    return rows.evaluateAll((rs) => rs.filter((r) => (r as HTMLElement).offsetParent !== null).map((r) => r.querySelector('.fpp-commit__subject')!.textContent));
  };
  expect(await filter('playlists'), 'by message').toEqual([COMMITS[1][0]]);
  expect(await filter('alice'), 'by author').toEqual([COMMITS[2][0], COMMITS[0][0]]);
  expect(await filter(shas[2].slice(0, 7)), 'by SHA').toEqual([COMMITS[0][0]]);
  await expect(page.locator('#shownCount')).toHaveText('1');
  // A limit shorter than the history says so; one out of range is the default.
  await page.goto('/changelog.php?limit=2');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('body')).toContainText('(limited to 2)');
  for (const limit of ['0', '-5', '99999']) {
    await page.goto(`/changelog.php?limit=${limit}`);
    await expect(rows, `limit=${limit}`).toHaveCount(3);
  }
});

test('HTML in a commit message shows as text and does not run', async ({ page }) => {
  // Regression: 8a8a39b93 ("fixed bug when html tags are in git messages").
  // The subject went into the page as it was, so a tag in it broke the layout
  // and a script in it ran.  (git itself strips < and > from author names.)
  const subject = 'fpp-tests: a <b>bold</b> claim & <img src=x onerror="window.fppTestsRan=1"> too';
  inPlayer('git', '--git-dir=/opt/fpp/.git', '--work-tree=/tmp', '-c', 'user.name=Alice Example', '-c', 'user.email=t@t',
    'commit', '-q', '--allow-empty', '-m', subject);
  await page.goto('/changelog.php');
  const shown = page.locator('#commitList .fpp-commit').first().locator('.fpp-commit__subject');
  await expect(shown).toHaveText(subject);
  await expect(shown.locator('b, img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fppTestsRan)).toBeUndefined();
});

// What a commit offers from the Advanced UI level on: its changes on GitHub,
// and a switch of this player to it.
const CACHE = `${MEDIA}/tmp/changelog-cache`;
function advanced(): () => void {
  const restore = snapshotSettings();
  setSettingInFile('uiLevel', '1');
  inPlayer('rm', '-f', CACHE);
  return () => { restore(); inPlayer('rm', '-f', CACHE); };
}
const git = (...args: string[]) => inPlayer('git', '--git-dir=/opt/fpp/.git', ...args).trim();

test('from the Advanced UI level on, a commit can be gone back to, and that commit is the one switched to', async ({ page }) => {
  const shas = git('log', '--format=%h').split('\n');
  await answerUpdateCheck(page);
  const switched: string[] = [];
  await page.route('**/gitCheckoutVersion.php*', (r) => {
    switched.push(`${r.request().method()} ${new URL(r.request().url()).searchParams.get('version')}`);
    return r.fulfill({ contentType: 'text/plain', body: 'Switch complete, fpp-tests\n' });
  });
  const rows = page.locator('#commitList .fpp-commit');
  const modal = page.locator('#versionModal');

  // The control: at the Basic level a commit is only listed.
  await page.goto('/changelog.php');
  await expect(rows).toHaveCount(3);
  await expect(page.locator('.fpp-commit__action')).toHaveCount(0);
  await expect(page.getByText('Update to Latest')).toHaveCount(0);

  const restore = advanced();
  try {
    await page.goto('/changelog.php');
    await rows.nth(1).click();
    await expect(modal).toBeVisible();
    await expect(page.locator('#versionModalSha')).toHaveText(shas[1]);
    await expect(page.locator('#versionModalMsg')).toHaveText(COMMITS[1][0]);
    await expect(page.locator('#versionModalGithub')).toHaveAttribute('href', `https://github.com/FalconChristmas/fpp/commit/${shas[1]}`);
    await modal.locator('.btn-close').click();
    await expect(modal).toBeHidden();
    expect(switched, 'looking at a commit switched to it').toEqual([]);

    // The row's own revert button, for another commit.
    await rows.nth(2).hover();
    await rows.nth(2).locator('.fpp-commit__action .fa-clock-rotate-left').click();
    await expect(page.locator('#versionModalSha')).toHaveText(shas[2]);
    await expect(modal).toHaveClass(/show/);
    await modal.getByRole('button', { name: 'Revert to this version' }).click();
    await expect(page.locator('#gitCheckoutText')).toHaveValue(/Switch complete, fpp-tests/);
    await expect(page.locator('#gitCheckout .modal-title')).toHaveText(`Switching to version: ${shas[2]}`);
    expect(switched).toEqual([`POST ${shas[2]}`]);

    await page.goto('/changelog.php');
    await page.getByText('Update to Latest').click();
    await expect.poll(() => switched).toEqual([`POST ${shas[2]}`, 'POST HEAD']);
  } finally {
    restore();
  }
});

test('gone back to an older version, the ChangeLog still lists the newer ones to return to', async ({ page }) => {
  const restore = advanced();
  try {
    const rows = page.locator('#commitList .fpp-commit');
    const current = page.locator('#commitList .fpp-commit--current .fpp-commit__subject');
    await answerUpdateCheck(page);
    // Seen on the branch, then switched as git_checkout_version leaves it.
    await page.goto('/changelog.php');
    await expect(rows).toHaveCount(3);
    await expect(current).toHaveText(COMMITS[2][0]);
    git('update-ref', '--no-deref', 'HEAD', git('rev-parse', 'HEAD~1'));
    // Lines that are not a commit's: a write cut short.
    inPlayer('sh', '-c', `printf '\n\nabc1234' >> ${CACHE}`);
    await page.goto('/changelog.php');
    await expect(rows.locator('.fpp-commit__subject')).toHaveText([COMMITS[2][0], COMMITS[1][0], COMMITS[0][0]]);
    await expect(current).toHaveText(COMMITS[1][0]);

    // Never seen on the branch: at least the versions up to this one.
    inPlayer('rm', '-f', CACHE);
    await page.goto('/changelog.php');
    await expect(rows.locator('.fpp-commit__subject')).toHaveText([COMMITS[1][0], COMMITS[0][0]]);
  } finally {
    restore();
  }
});
