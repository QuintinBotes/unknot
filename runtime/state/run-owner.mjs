import { execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { sha256 } from '../core/canonical.mjs';

let location;

function darwinLocation() {
  let boot;
  let host;
  try {
    boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    // Managed macOS sandboxes can deny sysctl while allowing signal 0.
  }
  try {
    const mac = networkInterfaces().en0?.find(({ mac }) => mac !== '00:00:00:00:00:00')?.mac;
    if (mac) host = sha256(`${hostname()}/${mac}`);
  } catch {
    // Without a boot session or a host fingerprint, the owner is unverified.
  }
  return { boot, host };
}

// Only inspect PIDs visible in the owner's environment. Project state can be
// opened from another machine or Linux PID namespace.
function pidLocation() {
  if (location !== undefined) return location;
  location = null;
  try {
    if (process.platform === 'linux') {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (boot && readlinkSync('/proc/self') === String(process.pid)) {
        location = { boot: `${boot}/${readlinkSync('/proc/self/ns/pid')}` };
      }
    } else if (process.platform === 'darwin') {
      location = darwinLocation();
    }
  } catch {
    // Liveness is unknown when the operating system cannot provide the identity.
  }
  return location;
}

function processInfo(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
      return { started: fields[19], state: fields[0] };
    }
    if (process.platform === 'darwin') {
      const info = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'state='], {
        encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim();
      const split = info.lastIndexOf(' ');
      return { started: info.slice(0, split).trim(), state: info.slice(split + 1) };
    }
  } catch {
    // A missing start time cannot establish PID reuse.
  }
  return {};
}

export function commandRunOwner() {
  return { kind: 'process', pid: process.pid, location: pidLocation(), started: processInfo(process.pid).started ?? null };
}

function samePidLocation(owner) {
  const local = pidLocation();
  if (!owner || !local) return false;
  if (owner.boot && local.boot) return owner.boot === local.boot;
  return Boolean(owner.host && owner.host === local.host);
}

export function runOwnerState(run) {
  const owner = run.owner;
  if (!owner) return 'unrecorded';
  if (owner.kind === 'persistent') return 'persistent';
  if (owner.kind !== 'process' || !samePidLocation(owner.location)
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return 'unverified';
  try {
    process.kill(owner.pid, 0);
  } catch (err) {
    return err.code === 'ESRCH' ? 'dead' : 'unverified';
  }
  const { started, state } = processInfo(owner.pid);
  if (state?.startsWith('Z') || (started && owner.started && started !== owner.started)) return 'dead';
  return 'live';
}
