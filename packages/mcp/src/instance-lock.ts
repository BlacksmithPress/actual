import { closeSync, fchmodSync, openSync } from 'fs';
import { DatabaseSync } from 'node:sqlite';

let held: DatabaseSync | undefined;

/**
 * Takes the one-writes-process lock on `<dataDir>.lock` (design D8): an open
 * `BEGIN EXCLUSIVE` transaction, which the operating system drops when this
 * process ends, however it ends. False while another process holds it.
 */
export function takeInstanceLock(dataDir: string) {
  if (held) return true;
  const path = `${dataDir}.lock`;
  const fd = openSync(path, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
  } catch {
    db.close();
    return false;
  }
  held = db;
  return true;
}

/** Lets the lock go (tests; the process ending does this otherwise). */
export function releaseInstanceLock() {
  held?.close();
  held = undefined;
}
