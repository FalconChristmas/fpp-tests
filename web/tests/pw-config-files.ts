import { test } from './fixtures';
import { inPlayer } from './container';
import { BACKUPS, MEDIA, exists, putFile, readFile, setSettingInFile, settingInFile } from './settings-file';

// The PipeWire config files a test writes in the player, put back after it, so
// the API's reading of them can be checked without a live PipeWire graph.
export function usesPipewireConfig(...names: string[]) {
  const path = (n: string) => `${MEDIA}/config/${n}`;
  const before = new Map<string, string | undefined>();
  test.beforeEach(() => {
    for (const n of names) before.set(n, exists(path(n)) ? readFile(path(n)) : undefined);
  });
  test.afterEach(() => {
    for (const n of names) {
      const old = before.get(n);
      if (old === undefined) inPlayer('rm', '-f', path(n));
      else putFile(path(n), old);
    }
  });
  return (name: string, content: unknown) => putFile(path(name), JSON.stringify(content));
}

// A PipeWire config page's test: the page in Advanced mode, the config files
// it saves absent at the start and put back after it, and the config backups
// its saves made removed.
export function usesPipewirePage(...names: string[]) {
  const listBackups = () => inPlayer('sh', '-c', `mkdir -p ${BACKUPS} && cd ${BACKUPS} && find . -type f | sort`).split('\n').filter((l) => l);
  const write = usesPipewireConfig(...names);
  let backend: string | undefined;
  let backups: string[] = [];
  test.beforeEach(() => {
    backend = settingInFile('MediaBackend');
    setSettingInFile('MediaBackend', 'pipewire');
    for (const n of names) inPlayer('rm', '-f', `${MEDIA}/config/${n}`);
    backups = listBackups();
  });
  test.afterEach(() => {
    setSettingInFile('MediaBackend', backend);
    // The backup a save starts may still be being written.
    inPlayer('sleep', '1');
    for (const f of listBackups()) if (!backups.includes(f)) inPlayer('rm', '-f', `${BACKUPS}/${f}`);
  });
  const read = (name: string): any => (exists(`${MEDIA}/config/${name}`) ? JSON.parse(readFile(`${MEDIA}/config/${name}`)) : null);
  return { write, read };
}
