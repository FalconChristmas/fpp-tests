import { test, expect } from './fixtures';
import { container } from './container';
import { keepingSettings } from './privacy-helpers';
import { SETTINGS, readFile, setSettingInFile } from './settings-file';

// PUT /api/settings/<name>/jsonValueUpdate changes part of a setting that
// holds JSON.  Anything it cannot merge is refused and the setting kept
// (common-php-helpers.spec.ts has an update that works).

test.skip(!container, 'edits the settings file inside the run-web.sh container');

test('an update that is not JSON, or of a setting that is not, changes nothing', async ({ request }) => {
  await keepingSettings(async () => {
    setSettingInFile('fppTestsJson', '{"a": 1}');
    setSettingInFile('fppTestsPlain', 'plain');
    const before = readFile(SETTINGS);
    const put = async (name: string, data: string) =>
      (await (await request.put(`/api/settings/${name}/jsonValueUpdate`, { data, headers: { 'Content-Type': 'text/plain' } })).json()).status;
    expect(await put('fppTestsJson', '{"a": ')).toBe('Error updating JSON value');
    expect(await put('fppTestsJson', '[1, 2]')).toBe('Error updating JSON value');
    expect(await put('fppTestsPlain', '{"a": 2}')).toBe('Error updating JSON value');
    expect(await put('fppTests%3DBad', '{"a": 2}')).toBe('Error updating JSON value');
    expect(readFile(SETTINGS)).toBe(before);
    expect(await put('fppTestsJson', '{"b": 2}')).toBe('OK');
    expect(readFile(SETTINGS)).not.toBe(before);
  });
});
