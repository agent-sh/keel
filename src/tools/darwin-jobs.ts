import { dlopen, ptr } from "bun:ffi";
import { closeSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

// Darwin's libproc ABI, from <libproc.h> and <sys/proc_info.h>.
// Both supported Mac architectures use the same layouts. Check the returned
// byte count before inspecting a structure (the process may have exited).
function load() {
  return dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listpids: { args: ["u32", "u32", "ptr", "i32"], returns: "i32" },
    proc_pidinfo: { args: ["i32", "i32", "u64", "ptr", "i32"], returns: "i32" },
    proc_pidfdinfo: { args: ["i32", "i32", "i32", "ptr", "i32"], returns: "i32" },
    proc_pid_rusage: { args: ["i32", "i32", "ptr"], returns: "i32" },
    mach_timebase_info: { args: ["ptr"], returns: "i32" },
    getsid: { args: ["i32"], returns: "i32" },
    // libsystem_kernel's fixed-argument entry. libc's shm_open is variadic
    // and takes mode on the stack on Apple Silicon; Bun FFI calls fixed ABIs.
    __shm_open: { args: ["ptr", "i32", "i32"], returns: "i32" },
    shm_unlink: { args: ["ptr"], returns: "i32" },
  });
}
let library: ReturnType<typeof load> | undefined;
const native = () => (library ??= load()).symbols;

// All processes of this user, or just the direct children of a given process.
export function darwinPids(parent?: number): Int32Array {
  const lib = native();
  const kind = parent === undefined ? 4 /* PROC_UID_ONLY */ : 6 /* PROC_PPID_ONLY */;
  const id = parent ?? process.getuid!();
  const capacity = parent === undefined ? Math.ceil(lib.proc_listpids(kind, id, null, 0) / 4) + 32 : 16;
  let pids = new Int32Array(capacity);
  for (;;) {
    const used = lib.proc_listpids(kind, id, ptr(pids), pids.byteLength);
    if (used < pids.byteLength) return pids.subarray(0, Math.max(0, used) / 4);
    pids = new Int32Array(pids.length * 2);
  }
}

const bsd = Buffer.alloc(136); // struct proc_bsdinfo
export function darwinProcess(pid: number) {
  const lib = native();
  if (lib.proc_pidinfo(pid, 3 /* PROC_PIDTBSDINFO */, 0, ptr(bsd), bsd.length) !== bsd.length || bsd.readUInt32LE(12) !== pid) return undefined;
  const state = bsd.readUInt32LE(4) === 5 /* SZOMB */ ? "Z" : "live";
  return { state, ended: state === "Z", name: cString(bsd, 48, 16), parent: bsd.readUInt32LE(16),
    group: bsd.readUInt32LE(100), session: lib.getsid(pid), start: `${bsd.readBigUInt64LE(120)}.${bsd.readBigUInt64LE(128)}` };
}

// Concurrent CPU and listener checks share a scan. Yield while reading a
// busy machine so a background agent cannot hold up a streaming turn.
let readingTable: ReturnType<typeof readProcessTable> | undefined;
export function darwinProcessTable() {
  return readingTable ??= readProcessTable().finally(() => { readingTable = undefined; });
}
async function readProcessTable() {
  const rows = new Map<number, NonNullable<ReturnType<typeof darwinProcess>>>();
  const pids = darwinPids();
  for (let i = 0; i < pids.length; i++) {
    if (i && i % 64 === 0) await new Promise<void>((done) => setImmediate(done));
    const pid = pids[i]!, row = darwinProcess(pid);
    if (row) rows.set(pid, row);
  }
  return rows;
}

const usage = Buffer.alloc(144); // struct rusage_info_v1
export function darwinResidentBytes(pid: number): number {
  if (native().proc_pid_rusage(pid, 1 /* RUSAGE_INFO_V1 */, ptr(usage)) !== 0) return 0;
  return Number(usage.readBigUInt64LE(64)); // ri_resident_size
}

const footprint = Buffer.alloc(296); // struct rusage_info_v4, <sys/resource.h>
export function darwinFootprint(pid: number) {
  if (native().proc_pid_rusage(pid, 4 /* RUSAGE_INFO_V4 */, ptr(footprint)) !== 0) return undefined;
  return { bytes: Number(footprint.readBigUInt64LE(72)), peak_bytes: Number(footprint.readBigUInt64LE(240)) };
}

let msPerTick: number | undefined;
function tickMs(): number {
  if (msPerTick === undefined) {
    const base = new Uint32Array(2);
    if (native().mach_timebase_info(ptr(base)) !== 0 || !base[1]) throw new Error("Could not read the Mac CPU timebase");
    msPerTick = base[0]! / base[1] / 1_000_000;
  }
  return msPerTick;
}
export function darwinCpuMs(pid: number): number | undefined {
  if (native().proc_pid_rusage(pid, 1 /* RUSAGE_INFO_V1 */, ptr(usage)) !== 0) return undefined;
  // Own user and system time, plus that of children already reaped.
  return Number(usage.readBigUInt64LE(16) + usage.readBigUInt64LE(24)
    + usage.readBigUInt64LE(96) + usage.readBigUInt64LE(104)) * tickMs();
}

// A single sample of a process's identity and costs, from struct proc_taskallinfo.
const task = Buffer.alloc(136 + 96);
export function darwinProcessUsage(pid: number) {
  if (native().proc_pidinfo(pid, 2 /* PROC_PIDTASKALLINFO */, 0, ptr(task), task.length) !== task.length
      || task.readUInt32LE(12) !== pid || task.readUInt32LE(4) === 5 /* SZOMB */) return undefined;
  const sec = task.readBigUInt64LE(120), usec = task.readBigUInt64LE(128);
  return { pid, ppid: task.readUInt32LE(16), name: cString(task, 64, 32) || cString(task, 48, 16),
    born: `${sec}.${usec}`, start: Number(sec) * 1000 + Number(usec) / 1000,
    rss: Number(task.readBigUInt64LE(136 + 8)), threads: task.readInt32LE(136 + 84),
    utime: Number(task.readBigUInt64LE(136 + 16)) * tickMs(), stime: Number(task.readBigUInt64LE(136 + 24)) * tickMs() };
}

const socket = Buffer.alloc(792); // struct socket_fdinfo
const readSocket = (pid: number, fd: number) => native().proc_pidfdinfo(pid, fd, 3 /* PROC_PIDFDSOCKETINFO */, ptr(socket), socket.length) === socket.length;
function listeningSocket(): boolean {
  switch (socket.readInt32LE(256)) { // psi.soi_kind
    case 2: return socket.readInt32LE(344) === 1; // SOCKINFO_TCP, tcpsi_state == TSI_S_LISTEN
    case 3: return !!(socket.readUInt16LE(188) & 2); // SOCKINFO_UN, soi_options & SO_ACCEPTCONN
    case 1: return socket.readInt32LE(180) === 17 && socket.readInt32LE(268) !== 0 && socket.readInt32LE(264) === 0; // UDP, local port without a peer
    default: return false;
  }
}

function descriptors(pid: number): Buffer {
  const lib = native();
  // PROC_PIDLISTFDS gives one { int fd; uint32_t type; } per descriptor.
  // Leave room for descriptors opened between sizing and reading the list.
  const size = lib.proc_pidinfo(pid, 1, 0, null, 0);
  if (size <= 0) return Buffer.alloc(0);
  let fds = Buffer.alloc(size + 128);
  for (;;) {
    const used = lib.proc_pidinfo(pid, 1, 0, ptr(fds), fds.length);
    if (used === fds.length) { fds = Buffer.alloc(fds.length * 2); continue; }
    return fds.subarray(0, Math.max(used, 0));
  }
}
function socketAt(pid: number, fds: Buffer, i: number): boolean {
  return fds.readUInt32LE(i + 4) === 2 /* PROX_FDTYPE_SOCKET */ && readSocket(pid, fds.readInt32LE(i));
}

export async function darwinListens(pid: number): Promise<boolean> {
  const fds = descriptors(pid);
  for (let i = 0; i + 8 <= fds.length; i += 8) {
    if (i && i % 512 === 0) await new Promise<void>((done) => setImmediate(done));
    if (socketAt(pid, fds, i) && listeningSocket()) return true;
  }
  return false;
}

// Normalize mapped IPv4 addresses so the two ends of a local connection
// compare equal even when the client and server use different socket families.
function ipAt(offset: number): string {
  const address = socket.toString("hex", offset, offset + 16);
  return socket.readInt32LE(184) === 2 /* AF_INET */ || address.startsWith("00000000000000000000ffff") ? address.slice(24) : address;
}
export function darwinTcpSockets(pid: number) {
  const fds = descriptors(pid);
  const out: { state: number; port: number; local: string; remote: string; loopback: boolean }[] = [];
  for (let i = 0; i + 8 <= fds.length; i += 8) {
    if (!socketAt(pid, fds, i) || socket.readInt32LE(256) !== 2 /* SOCKINFO_TCP */) continue;
    const state = socket.readInt32LE(344);
    if (state !== 1 && state !== 4) continue; // listening or established
    const port = socket.readUInt16BE(268), ip = ipAt(312);
    // The portal dials 127.0.0.1. A wildcard IPv6 socket qualifies only if
    // the kernel also accepts IPv4 here (insi_vflag & INI_IPV4).
    const loopback = ip === "7f000001" || ip === "00000000" || (ip === "00000000000000000000000000000000" && !!(socket[288]! & 1));
    out.push({ state, port, local: `${ip}:${port}`, remote: `${ipAt(296)}:${socket.readUInt16BE(264)}`, loopback });
  }
  return out;
}

function cString(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  return buf.toString("utf8", offset, end < 0 ? offset + length : Math.min(end, offset + length));
}

// A zero-length POSIX shared memory object, unlinked before spawn. Its name
// remains readable through fd 3 in the child and descendants that inherit it,
// even after setsid or a daemon restart. No process environments are read.
export const darwinMarkName = (mark: string, stateId?: string) =>
  `/keel-${createHash("sha256").update(`${stateId ?? ""}\0${mark}`).digest("hex").slice(0, 24)}`;

export function openDarwinMark(name: string): number {
  const lib = native();
  const bytes = Buffer.from(`${name}\0`);
  const fd = lib.__shm_open(ptr(bytes), 0x200 | 0x800 /* O_CREAT | O_EXCL | O_RDONLY */, 0o600);
  if (fd < 0) throw new Error("Could not create the Mac job's process marker");
  if (lib.shm_unlink(ptr(bytes)) !== 0) {
    closeSync(fd);
    throw new Error("Could not unlink the Mac job's process marker");
  }
  return fd;
}

const shm = Buffer.alloc(1192); // struct pshm_fdinfo
export function darwinMark(pid: number): string | undefined {
  if (native().proc_pidfdinfo(pid, 3, 5 /* PROC_PIDFDPSHMINFO */, ptr(shm), shm.length) !== shm.length) return undefined;
  const name = cString(shm, 168, 32);
  return name.startsWith("/keel-") ? name : undefined;
}

// A wrapper started by an older Mac daemon has no marker or saved birth time.
// Its stdout still references its own log. Check that identity and group
// before taking back a live wrapper. The exit sidecar remains readable.
export function darwinWritesLog(pid: number, log: string): boolean {
  const info = Buffer.alloc(176); // struct vnode_fdinfo
  if (native().proc_pidfdinfo(pid, 1, 1 /* PROC_PIDFDVNODEINFO */, ptr(info), info.length) !== info.length) return false;
  if (!(info.readUInt32LE(0) & 2 /* fi_openflags: FWRITE */)) return false;
  try {
    const st = statSync(log, { bigint: true });
    return BigInt(info.readUInt32LE(24)) === BigInt.asUintN(32, st.dev) && info.readBigUInt64LE(32) === st.ino;
  } catch { return false; }
}

function collect(by: Map<string, number[]>, pid: number, wanted?: Set<string>) {
  const name = darwinMark(pid);
  if (!name || (wanted && !wanted.has(name))) return;
  const group = by.get(name);
  if (group) group.push(pid);
  else by.set(name, [pid]);
}

export function darwinMarksNow(): Map<string, number[]> {
  const by = new Map<string, number[]>();
  for (const pid of darwinPids()) collect(by, pid);
  return by;
}

export async function darwinMarks(wanted: string[]): Promise<Map<string, number[]>> {
  const by = new Map<string, number[]>(), names = new Set(wanted);
  const pids = darwinPids();
  for (let i = 0; i < pids.length; i++) {
    if (i && i % 64 === 0) await new Promise<void>((done) => setImmediate(done));
    collect(by, pids[i]!, names);
  }
  return by;
}
