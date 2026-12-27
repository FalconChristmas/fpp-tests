import { execFileSync } from 'child_process';
import { container, inPlayer } from './container';
import { writeFile } from './plugin-backfill';

// Runs PHP in the player with some files made up: www/config.php and
// common.php ask /proc, /sys and /etc which board they are on, and a
// container cannot write there.  PHP's own file functions go through a
// wrapper that answers for the paths named (a string: the contents; null:
// not there; { dir: PATH }: that directory instead) and everything else is
// as it is.  Not seen by it: realpath(), glob() and commands that are run.
// FPP's own code is unmodified, and loaded by `code`.
export type Fake = string | null | { dir: string };

export function phpWithFiles(files: Record<string, Fake>, code: string, args: string[] = []): string {
  const root = `/tmp/fpp-tests-files-${process.pid}`;
  const map: Record<string, string> = {};
  try {
    inPlayer('mkdir', '-p', root);
    Object.entries(files).forEach(([path, fake], i) => {
      map[path] = fake === null ? `${root}/none/${i}` : typeof fake === 'string' ? `${root}/${i}` : fake.dir;
      if (typeof fake === 'string') writeFile(map[path], fake);
    });
    writeFile(`${root}/map.json`, JSON.stringify(map));
    writeFile(`${root}/run.php`, `<?php
$fppTestsMap = json_decode(file_get_contents('${root}/map.json'), true);
${WRAPPER}
FppTestsFiles::$map = $fppTestsMap;
FppTestsFiles::on();
${code}
`);
    return execFileSync('docker', ['exec', container, 'php', '-d', 'display_errors=stderr', ...args, `${root}/run.php`], { encoding: 'utf8' });
  } finally {
    inPlayer('rm', '-rf', root);
  }
}

const WRAPPER = `
class FppTestsFiles {
  static $map; public $context; private $h;
  static function on() { stream_wrapper_unregister('file'); stream_wrapper_register('file', 'FppTestsFiles'); }
  static function path($p) {
    if (strncmp($p, 'file://', 7) === 0) $p = substr($p, 7);
    foreach (self::$map as $from => $to) {
      if ($p === $from || strncmp($p, $from . '/', strlen($from) + 1) === 0) return $to . substr($p, strlen($from));
    }
    return $p;
  }
  // The real thing, with the wrapper out of the way.
  static function real($f) {
    stream_wrapper_restore('file');
    try { return $f(); } finally { self::on(); }
  }
  function stream_open($p, $mode, $options, &$opened) {
    $this->h = self::real(function () use ($p, $mode) { return @fopen(self::path($p), $mode); });
    return $this->h !== false;
  }
  function stream_read($n) { return fread($this->h, $n); }
  function stream_write($d) { return fwrite($this->h, $d); }
  function stream_eof() { return feof($this->h); }
  function stream_tell() { return ftell($this->h); }
  function stream_seek($o, $w) { return fseek($this->h, $o, $w) === 0; }
  function stream_flush() { return fflush($this->h); }
  function stream_close() { fclose($this->h); }
  function stream_stat() { return fstat($this->h); }
  function stream_lock($op) { return $op ? flock($this->h, $op) : true; }
  function stream_truncate($n) { return ftruncate($this->h, $n); }
  function stream_set_option($o, $a, $b) { return false; }
  function stream_metadata($p, $o, $v) {
    return self::real(function () use ($p, $o, $v) {
      $p = self::path($p);
      if ($o === STREAM_META_TOUCH) return $v ? touch($p, ...$v) : touch($p);
      if ($o === STREAM_META_ACCESS) return chmod($p, $v);
      return false;
    });
  }
  function url_stat($p, $flags) {
    return self::real(function () use ($p, $flags) {
      $p = self::path($p);
      clearstatcache(true, $p);
      return ($flags & STREAM_URL_STAT_LINK) ? @lstat($p) : @stat($p);
    });
  }
  function mkdir($p, $mode, $o) { return self::real(function () use ($p, $mode, $o) { return @mkdir(self::path($p), $mode, (bool) ($o & STREAM_MKDIR_RECURSIVE)); }); }
  function rmdir($p, $o) { return self::real(function () use ($p) { return rmdir(self::path($p)); }); }
  function unlink($p) { return self::real(function () use ($p) { return unlink(self::path($p)); }); }
  function rename($a, $b) { return self::real(function () use ($a, $b) { return rename(self::path($a), self::path($b)); }); }
  function dir_opendir($p, $o) { $this->h = self::real(function () use ($p) { return @opendir(self::path($p)); }); return $this->h !== false; }
  function dir_readdir() { return readdir($this->h); }
  function dir_rewinddir() { rewinddir($this->h); return true; }
  function dir_closedir() { closedir($this->h); return true; }
}
`;
