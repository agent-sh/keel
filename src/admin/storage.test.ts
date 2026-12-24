// A backup is only a backup if it restores: back up a store with a session,
// events and an attachment, restore it into an empty state folder, and read
// the same thing back from a fresh Store. A changed file fails the check.
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, mock, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus } from "../core/bus.ts";
import { logOf } from "../core/log-pages.ts";
import { Store } from "../core/store.ts";
import { attachmentPath, saveAttachment, setAttachmentsRoot } from "../engine/attachments.ts";
import { adminCommands } from "../cli/admin.ts";
import { mobileCommands } from "../cli/mobile.ts";
import { loadSettings, patchSettings } from "./settings.ts";
import { HASH_CHUNK, hashFile, REPORT_MAX_AGE_MS, restore, shownReport, Storage, undoCutRestore, verify } from "./storage.ts";

// These tests write a database of their own to disk; under a disk stall of a
// shared machine a write waits seconds, and the 5 s default was passed in
// whole-suite runs by tests that take milliseconds alone.
setDefaultTimeout(20_000);

// The tests below read a list of the newest backups made seconds apart: the count of the newest that stay
// is what they set (the retention by days has its own test, retain.test.ts).
beforeAll(() => void patchSettings({ backup: { recent: 5, days: 0 } }));
afterAll(() => void patchSettings({ backup: { recent: null, days: null } }));

test("a backup restores into an empty state folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const image = { type: "image", media_type: "image/png", data: "iVBORw0KGgo=" };
    src.append(s.id, "user", { text: "hello", images: [image] });
    src.append(s.id, "assistant", { blocks: [{ type: "text", text: "hi" }], model: "p:m", usage: {}, stop: "end_turn" });
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const b = await storage.backup("test");
    expect(b.sessions).toBe(1);
    expect(b.events).toBe(2);

    const dst = join(root, "dst");
    const r = restore(dst, b.path);
    expect(r.ok).toBe(true);
    const back = new Store(dst);
    expect(back.session(s.id)?.title).toBe("kept");
    expect(back.events(s.id).map((e) => [e.id, e.seq, e.kind])).toEqual(src.events(s.id).map((e) => [e.id, e.seq, e.kind]));
    expect(back.events(s.id)[0]!.data.images[0].data).toBe(image.data);

    appendFileSync(join(b.path, "keel.db.zst"), "x");
    const bad = verify(b.path);
    expect(bad.ok).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A backup is made in a worker: the daemon's loop goes on turning while the
// database is copied, hashed and checked, and a second backup asked for
// meanwhile waits its turn.
test("the loop turns while a backup is made", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    for (let i = 0; i < 200; i++) src.append(s.id, "user", { text: "x".repeat(4000) });
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    let turns = 0;
    const tick = setInterval(() => turns++, 1);
    const [a, b] = await Promise.all([storage.backup("one"), storage.backup("two")]);
    clearInterval(tick);
    expect(turns).toBeGreaterThan(0);
    expect(a.name).not.toBe(b.name);
    expect(storage.backups().map((x) => x.reason)).toEqual(["two", "one"]);
    expect(readdirSync(join(src.stateDir, "backups")).filter((d) => d.endsWith(".partial"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The ways a backup holds the database, each restored by `keel restore` into
// a folder of its own: compressed whole, as the pages that changed since the
// full backup before it, compressed from a copy (the daemon could not empty
// its log: another reader held it), and the plain copy an older keel wrote.
// Each restore reads as the store did when that backup was made.
const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const restoredBy = async (backup: string, into: string) => {
  const said: string[] = [];
  const log = console.log, err = console.error;
  console.log = console.error = (...a: unknown[]) => void said.push(a.join(" "));
  try { return { code: await adminCommands.restore([backup, "--state-dir", into]), said: said.join("\n") }; } finally { console.log = log; console.error = err; }
};
const textsOf = (state: string) => {
  const d = new Database(join(state, "keel.db"), { readonly: true });
  try { return d.query<{ t: string }, []>("SELECT json_extract(data, '$.text') AS t FROM events ORDER BY seq").all().map((r) => r.t.slice(0, 12)); } finally { d.close(); }
};

test("every kind of backup restores by itself", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const want: Record<string, string[]> = {};
    const made = async (name: string) => { const b = await storage.backup(name); want[name] = textsOf(src.stateDir); return b; };

    writeFileSync(join(src.stateDir, "catalog.json"), JSON.stringify({ models: "m".repeat(5000) }));
    writeFileSync(join(src.stateDir, "settings.json"), JSON.stringify({ backup: { keep: 5 } }));
    const full = await made("full");
    say("two");
    writeFileSync(join(src.stateDir, "settings.json"), JSON.stringify({ backup: { keep: 6 } }));
    const delta = await made("delta");
    // A state file that did not change is the first backup's copy under a second name; a changed one is copied.
    const inode = (b: { path: string }, f: string) => statSync(join(b.path, f)).ino;
    expect([inode(delta, "catalog.json") === inode(full, "catalog.json"), inode(delta, "settings.json") === inode(full, "settings.json")]).toEqual([true, false]);
    expect(readFileSync(join(delta.path, "settings.json"), "utf8")).toContain('"keep":6');
    // A reader of another program holds the log: the daemon cannot empty it.
    const reader = new Database(join(src.stateDir, "keel.db"), { readonly: true });
    reader.run("BEGIN");
    reader.query("SELECT COUNT(*) FROM events").get();
    say("three");
    const copied = await made("copied");
    reader.close();
    say("four");
    // What a keel before this one wrote: a plain copy and a manifest that names it.
    const older = join(src.stateDir, "backups", "keel-2020-01-01T00-00-00-000Z");
    mkdirSync(older);
    src.db.run(`VACUUM INTO '${join(older, "keel.db")}'`);
    writeFileSync(join(older, "manifest.json"), JSON.stringify({ created_ms: 1, reason: "older", sessions: 1, events: 303, files: [{ name: "keel.db", bytes: statSync(join(older, "keel.db")).size, sha256: hashFile(join(older, "keel.db")) }] }));
    want.older = textsOf(src.stateDir);
    say("five"); // in no backup

    expect([full.kind, delta.kind, delta.base, copied.kind]).toEqual(["full", "delta", full.name, "full"]);
    // A full backup is read back whole before it has its name; a delta is checked for its pages, and whole a little later.
    expect([full.checked, delta.checked, copied.checked]).toEqual(["whole", "pages", "whole"]);
    expect(manifestOf(delta.path).database.checked).toBe("pages");
    // The later check: the delta is read back whole to its hash. With the day's check: the backup read longest
    // ago is read to its hash again, and the newest as a restore would take it.
    expect(await storage.checkBackups(true)).toEqual({ checked: 3, failed: [], store_ok: true });
    expect(storage.backups().find((b) => b.name === delta.name)).toMatchObject({ checked: "whole" });
    const checkedOf = (b: { path: string }) => JSON.parse(readFileSync(join(b.path, "checked.json"), "utf8"));
    expect(checkedOf(delta)).toMatchObject({ ok: true });
    expect(checkedOf(delta).deep_ms).toBeUndefined();
    expect(checkedOf(copied)).toMatchObject({ ok: true, deep_ms: expect.any(Number) });
    expect(checkedOf({ path: older })).toMatchObject({ ok: true, again_ms: expect.any(Number) });
    // Nothing was left beside the backups by it, and it is not made again within the day.
    expect(readdirSync(join(src.stateDir, "backups")).filter((f) => f.startsWith(".check-"))).toEqual([]);
    expect(await storage.checkBackups(true)).toEqual({ checked: 0, failed: [], store_ok: null });
    expect(await storage.checkBackups()).toEqual({ checked: 0, failed: [], store_ok: null });
    expect([manifestOf(full.path).database.source, manifestOf(delta.path).database.source, manifestOf(copied.path).database.source]).toEqual(["file", "file", "vacuum"]);
    // The delta holds the pages that changed, not the database: a few of its hundreds.
    expect(manifestOf(delta.path).database.changed).toBeLessThan(manifestOf(delta.path).database.pages / 10);
    expect(readdirSync(delta.path).sort()).toEqual(["catalog.json", "checked.json", "keel.db.delta.zst", "manifest.json", "settings.json"]);
    expect(statSync(join(delta.path, "keel.db.delta.zst")).size).toBeLessThan(statSync(join(full.path, "keel.db.zst")).size / 2);
    for (const [name, path] of [["full", full.path], ["delta", delta.path], ["copied", copied.path], ["older", older]] as const) {
      expect(verify(path)).toMatchObject({ ok: true, sessions: 1, events: want[name]!.length });
      const dst = join(root, `restored-${name}`);
      expect(await restoredBy(path, dst)).toMatchObject({ code: 0 });
      expect(textsOf(dst)).toEqual(want[name]!);
      // Nothing of the backup's own files lands in the state, and it opens as a store.
      expect(readdirSync(dst).filter((f) => f.startsWith("keel.db")).sort()).toEqual(["keel.db"]);
      const back = new Store(dst);
      expect(back.session(s.id)?.title).toBe("kept");
      back.db.close();
    }
    expect(want.full!.length).toBe(300);
    expect(want.delta!.at(-1)).toBe("two".padEnd(12));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A delta is read over its full backup: with that one damaged or gone the
// restore refuses and leaves the state alone, the list says which backup
// cannot be restored, and the next backup is a full one again. A full backup
// stays while a kept backup needs it, past the number that is kept.
test("a delta without its full backup is refused, and the next backup is whole again", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const full = await storage.backup("full");
    const deltas = [];
    for (let i = 0; i < 6; i++) { say(`more ${i}`); deltas.push(await storage.backup(`delta ${i}`)); }
    expect(deltas.map((d) => [d.kind, d.base])).toEqual(deltas.map(() => ["delta", full.name]));
    // Five are kept, and the full backup they are read over with them.
    expect(storage.backups().map((b) => b.reason)).toEqual(["delta 5", "delta 4", "delta 3", "delta 2", "delta 1", "full"]);

    // A copy kept elsewhere (docs/backup-and-restore.md): the delta with its full backup beside it restores, alone it does not.
    const away = join(root, "away"), kept = deltas.at(-1)!;
    cpSync(kept.path, join(away, kept.name), { recursive: true });
    expect((await restoredBy(join(away, kept.name), join(root, "from-away"))).said).toContain(`the pages that changed since the backup ${full.name}, and that one is gone`);
    cpSync(full.path, join(away, full.name), { recursive: true });
    expect(await restoredBy(join(away, kept.name), join(root, "from-away"))).toMatchObject({ code: 0 });
    expect(textsOf(join(root, "from-away")).at(-1)).toBe("more 5".padEnd(12));

    const dst = join(root, "dst");
    const live = new Store(dst);
    live.createSession({ model: "p:m", workspace: root, title: "in use" });
    live.db.close();
    const bytes = readFileSync(join(full.path, "keel.db.zst"));
    const damaged = Buffer.from(bytes);
    damaged[damaged.length >> 1]! ^= 1;
    writeFileSync(join(full.path, "keel.db.zst"), damaged);
    const last = deltas.at(-1)!;
    expect(verify(last.path).ok).toBe(false);
    // The check that follows a backup finds it: the deltas kept are said not to read back, and their full backup
    // with them (read back in the worker, not here). A full backup is made at once and is the newest known whole.
    const captured: string[] = [];
    (storage as any).errors = { capture: (_s: string, e: Error) => void captured.push(e.message) };
    const found = await storage.checkBackups();
    expect([found.checked, found.store_ok, found.full?.startsWith("keel-")]).toEqual([5, true, true]);
    expect(found.failed.sort()).toEqual(deltas.slice(1).map((d) => d.name).sort());
    expect(storage.backups().map((b) => [b.reason, !!b.failed, !!b.newest_whole])).toEqual([
      ["after a backup failed its check", false, true], ["delta 5", true, false], ["delta 4", true, false], ["delta 3", true, false], ["delta 2", true, false], ["full", true, false],
    ]);
    expect(storage.backups()[0]).toMatchObject({ name: found.full, kind: "full", checked: "whole" });
    // Told once, with what was done about it.
    expect(captured).toEqual([expect.stringContaining("5 backups (")]);
    expect(captured[0]).toContain("do not read back");
    expect(captured[0]).toContain(`A full backup was made now: ${found.full}.`);
    // The next backup holds the changes since the new full backup, and reads back.
    say("after the check");
    const onNew = await storage.backup("on the new one");
    expect([onNew.kind, onNew.base, verify(onNew.path).ok]).toEqual(["delta", found.full!, true]);
    rmSync(onNew.path, { recursive: true });
    rmSync(join(src.stateDir, "backups", found.full!), { recursive: true });
    for (const b of storage.backups()) rmSync(join(b.path, "checked.json"), { force: true });
    const refused = await restoredBy(last.path, dst);
    expect(refused.code).not.toBe(0);
    expect(refused.said).toContain("the backup cannot be restored");
    expect(titles(join(dst, "keel.db"))).toEqual(["in use"]);
    expect(readdirSync(dst).filter((f) => f.startsWith(".restore-") || f.startsWith("before-restore-"))).toEqual([]);

    // The next backup finds its delta does not read back over that full backup: it is a full one.
    say("after the damage");
    const whole = await storage.backup("whole again");
    expect([whole.kind, verify(whole.path).ok]).toEqual(["full", true]);
    writeFileSync(join(full.path, "keel.db.zst"), bytes);
    expect(verify(last.path).ok).toBe(true);

    // Gone altogether: the list marks what was read over it.
    rmSync(full.path, { recursive: true });
    expect(storage.backups().filter((b) => b.base_missing).map((b) => b.reason)).toEqual(["delta 5", "delta 4", "delta 3"]);
    expect((await restoredBy(last.path, dst)).said).toContain(`the pages that changed since the backup ${full.name}, and that one is gone`);
    expect(titles(join(dst, "keel.db"))).toEqual(["in use"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The daemon writes while a backup is made: the backup holds the store as it
// was at one moment, every event up to one and none after it.
test("a backup made while the store is written holds one moment of it", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "busy" });
    const say = (i: number) => src.append(s.id, "user", { text: String(i).padEnd(12) + "x".repeat(2000) });
    let n = 0;
    for (; n < 2000; n++) say(n);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    await storage.backup("first");
    let done = false;
    const second = storage.backup("second").finally(() => (done = true));
    while (!done) { for (let k = 0; k < 20; k++) say(n++); await new Promise((r) => setImmediate(r)); }
    const b = await second;
    expect(b.kind).toBe("delta");
    const dst = join(root, "dst");
    restore(dst, b.path);
    const got = textsOf(dst).map((t) => Number(t));
    expect(got.length).toBe(b.events!);
    expect(got.length).toBeGreaterThanOrEqual(2000);
    expect(got.length).toBeLessThan(n);
    expect(got).toEqual(got.map((_, i) => i));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The owner's config folder goes with the state. A restore puts its files
// back only into a folder the caller names, each at the mode the live file
// has, with what it replaced kept as .prev. A sign-in is neither copied nor
// put back, and nothing in the folder can fail a backup.
test("a backup carries the config folder, and a restore puts it back where it is told to", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  const config = join(root, "config");
  try {
    fs.mkdirSync(join(config, "agents"), { recursive: true });
    writeFileSync(join(config, "mcp.json"), '{"servers":{"a":{"command":"a"}}}');
    writeFileSync(join(config, "agents", "scout.md"), "scout");
    writeFileSync(join(config, "fcm-service-account.json"), "key");
    fs.chmodSync(join(config, "fcm-service-account.json"), 0o600);
    writeFileSync(join(config, "xai-auth.json"), "grant-then");
    writeFileSync(join(config, "mcp.json.prev"), "older");
    fs.symlinkSync("/etc/hostname", join(config, "linked"));
    // A tool's own store is not configuration, and a file that cannot be read fails nothing.
    for (const d of [".venv", "skills/x/node_modules", "skills/x"]) fs.mkdirSync(join(config, d), { recursive: true });
    writeFileSync(join(config, ".venv", "big.bin"), "x".repeat(4096));
    writeFileSync(join(config, "skills", "x", "node_modules", "p.js"), "p");
    writeFileSync(join(config, "skills", "x", "SKILL.md"), "skill");
    writeFileSync(join(config, "skills", "x", "locked.txt"), "no");
    fs.chmodSync(join(config, "skills", "x", "locked.txt"), 0);
    const src = new Store(join(root, "src"));
    src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const caught: unknown[][] = [];
    const storage = new Storage(src, {} as any, new Bus(), { capture: (...a: unknown[]) => caught.push(a) } as any, config);
    const b = await storage.backup("test");
    const mode = (p: string) => fs.statSync(p).mode & 0o777;
    const held = (dir: string, under = ""): string[] => readdirSync(join(dir, under)).flatMap((n) => (fs.statSync(join(dir, under, n)).isDirectory() ? held(dir, join(under, n)) : [join(under, n)])).sort();
    expect(held(join(b.path, "config"))).toEqual(["agents/scout.md", "fcm-service-account.json", "mcp.json", "skills/x/SKILL.md"]);
    const manifest = JSON.parse(readFileSync(join(b.path, "manifest.json"), "utf8"));
    expect(manifest.config.dir).toBe(config);
    expect(manifest.config.skipped.map((x: { name: string }) => x.name)).toEqual(["skills/x/locked.txt"]);
    expect(caught.length).toBe(1);
    // No copy is easier to read than its original.
    expect(mode(join(b.path, "config", "fcm-service-account.json"))).toBe(0o600);
    expect(mode(join(b.path, "config"))).toBe(0o700);
    expect(verify(b.path).ok).toBe(true);
    // A keel from before config was carried checks the files the manifest lists and names the first one missing: this sentence.
    expect(manifest.files[0].name).toStartWith("a keel that knows backups with a config folder");
    expect(existsSync(join(b.path, manifest.files[0].name))).toBe(false);

    // The next backup: an unchanged file is a second name for the first backup's copy, a changed one is copied.
    writeFileSync(join(config, "agents", "scout.md"), "scout, changed");
    const b2 = await storage.backup("test");
    const ino = (p: string) => fs.statSync(p).ino;
    expect(ino(join(b2.path, "config", "mcp.json"))).toBe(ino(join(b.path, "config", "mcp.json")));
    expect(ino(join(b2.path, "config", "agents", "scout.md"))).not.toBe(ino(join(b.path, "config", "agents", "scout.md")));
    expect(ino(join(b2.path, "config", "mcp.json"))).not.toBe(ino(join(config, "mcp.json"))); // never the live file
    expect(readFileSync(join(b2.path, "config", "agents", "scout.md"), "utf8")).toBe("scout, changed");
    expect(verify(b2.path).ok).toBe(true);
    src.db.close();

    // Since the first backup: a server list changed and narrowed to the owner, a file lost, a newer sign-in, a file the backup never held.
    writeFileSync(join(config, "mcp.json"), '{"servers":{}}');
    fs.chmodSync(join(config, "mcp.json"), 0o600);
    rmSync(join(config, "agents", "scout.md"));
    writeFileSync(join(config, "xai-auth.json"), "grant-now");
    writeFileSync(join(config, "hooks.json"), "{}");
    // Not told a config folder: the state alone.
    expect(restore(join(root, "src"), b.path).config_files).toBe(0);
    expect(readFileSync(join(config, "mcp.json"), "utf8")).toBe('{"servers":{}}');
    const r = restore(join(root, "src"), b.path, config);
    expect(r.config_files).toBe(2);
    expect(readFileSync(join(config, "mcp.json"), "utf8")).toBe('{"servers":{"a":{"command":"a"}}}');
    expect(mode(join(config, "mcp.json"))).toBe(0o600); // the mode the owner gave it since
    expect(readFileSync(join(config, "mcp.json.prev"), "utf8")).toBe('{"servers":{}}');
    expect(readFileSync(join(config, "agents", "scout.md"), "utf8")).toBe("scout");
    expect(mode(join(config, "fcm-service-account.json"))).toBe(0o600);
    expect(readFileSync(join(config, "xai-auth.json"), "utf8")).toBe("grant-now");
    expect(readFileSync(join(config, "hooks.json"), "utf8")).toBe("{}");
    // A changed config file in a backup fails its check, as any other file of it does.
    fs.chmodSync(join(b.path, "config", "agents", "scout.md"), 0o600);
    writeFileSync(join(b.path, "config", "agents", "scout.md"), "other");
    expect(() => restore(join(root, "dst"), b.path, config)).toThrow("changed since the backup was made");
  } finally {
    fs.chmodSync(join(config, "skills", "x", "locked.txt"), 0o600);
    rmSync(root, { recursive: true, force: true });
  }
});

// keel restore, from a shell whose config folder is neither the one the
// backup was made from nor anything to do with the state folder named: the
// case that would rewrite the owner's servers with a scratch daemon's.
// A file that did not change shares the previous backup's copy. A copy that
// was changed inside a backup since is not shared again: the next backup
// holds the live file and checks out, where it used to carry the damage on.
test("a backup holds no MCP server's sign-in, and a restore leaves the one that is there", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    src.createSession({ model: "p:m", workspace: root, title: "kept" });
    writeFileSync(join(src.stateDir, "mcp-oauth.json"), "then");
    writeFileSync(join(src.stateDir, "mcp-pins.json"), "{}");
    const b = await new Storage(src, {} as any, new Bus(), {} as any).backup("test");
    src.db.close();
    expect([existsSync(join(b.path, "mcp-oauth.json")), existsSync(join(b.path, "mcp-pins.json"))]).toEqual([false, true]);
    expect(readFileSync(join(b.path, "manifest.json"), "utf8")).not.toContain("mcp-oauth");
    // One an earlier keel made holds the file: it is not put back.
    writeFileSync(join(b.path, "mcp-oauth.json"), "then");
    const dst = join(root, "dst");
    restore(dst, b.path);
    expect(existsSync(join(dst, "mcp-oauth.json"))).toBe(false);
    writeFileSync(join(dst, "mcp-oauth.json"), "now");
    const r = restore(dst, b.path);
    expect(readFileSync(join(dst, "mcp-oauth.json"), "utf8")).toBe("now");
    expect(existsSync(join(r.aside, "mcp-oauth.json"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a config copy damaged inside one backup is not linked into the next", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  const config = join(root, "config");
  try {
    fs.mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "mcp.json"), '{"servers":{"a":{"command":"a"}}}');
    const store = new Store(join(root, "src"));
    store.createSession({ model: "p:m", workspace: root, title: "kept" });
    const storage = new Storage(store, {} as any, new Bus(), { capture: () => {} } as any, config);
    const one = await storage.backup("test");
    const two = await storage.backup("test");
    expect(fs.statSync(join(two.path, "config", "mcp.json")).ino).toBe(fs.statSync(join(one.path, "config", "mcp.json")).ino);
    // Written in place, so every backup linked to it changes with it.
    writeFileSync(join(two.path, "config", "mcp.json"), '{"servers":{"b":{"command":"b"}}}');
    const three = await storage.backup("test");
    expect(verify(three.path).ok).toBe(true);
    expect(fs.readFileSync(join(three.path, "config", "mcp.json"), "utf8")).toBe('{"servers":{"a":{"command":"a"}}}');
    store.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keel restore leaves the config folder alone unless asked, and asks for the folder when it is another", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  const made = join(root, "made-config"), shell = join(root, "shell-config"), other = join(root, "other-config");
  const kept = process.env.KEEL_CONFIG_DIR;
  const said: string[] = [];
  const log = console.log, error = console.error;
  console.log = console.error = (...a: unknown[]) => { said.push(a.join(" ")); };
  try {
    for (const [d, text] of [[made, '{"servers":{"stand-in":{"command":"x"}}}'], [shell, '{"servers":{"owners":{"command":"y"}}}']] as const) {
      fs.mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "mcp.json"), text);
    }
    const src = new Store(join(root, "one"));
    src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const b = await new Storage(src, {} as any, new Bus(), {} as any, made).backup("test");
    src.db.close();
    const state = join(root, "two");
    const run = async (...args: string[]) => { said.length = 0; return adminCommands.restore([b.path, "--state-dir", state, ...args]); };
    const servers = (d: string) => readFileSync(join(d, "mcp.json"), "utf8");
    process.env.KEEL_CONFIG_DIR = shell;

    expect(await run()).toBe(0);
    expect(servers(shell)).toContain("owners");
    expect(said.join("\n")).toContain(`left alone: the 1 config file this backup carries, from ${made}`);
    expect(said.join("\n")).toContain(`--config=${made}`);
    expect(new Store(state).sessions().length).toBe(1);

    // Asked, but this shell's folder is not the backup's: nothing moves, the state included.
    const before = readdirSync(state).sort();
    expect(await run("--config")).toBe(1);
    expect(said.join("\n")).toContain(`came from ${made}, and this shell's config folder is ${shell}`);
    expect(servers(shell)).toContain("owners");
    expect(readdirSync(state).sort()).toEqual(before);

    // The folder spelled out, and the shell the backup was made from.
    expect(await run(`--config=${other}`)).toBe(0);
    expect(servers(other)).toContain("stand-in");
    expect(said.join("\n")).toContain(`into ${other}, which is not the folder they came from (${made})`);
    expect(servers(shell)).toContain("owners");
    process.env.KEEL_CONFIG_DIR = made;
    writeFileSync(join(made, "mcp.json"), '{"servers":{}}');
    expect(await run("--config")).toBe(0);
    expect(servers(made)).toContain("stand-in");
    expect(said.join("\n")).toContain(`put back 1 of 1 config file into ${made}`);
    expect(servers(shell)).toContain("owners");

    // "--config DIR" with a space, from the shell the backup was made in: the
    // folder would be read as a second backup and the files put into the
    // shell's own folder. Refused, with nothing moved.
    writeFileSync(join(made, "mcp.json"), '{"servers":{"edited-since":{"command":"z"}}}');
    const stateBefore = readdirSync(state).sort();
    expect(await run("--config", other)).toBe(1);
    expect(said.join("\n")).toContain("--config=DIR");
    expect(servers(made)).toContain("edited-since");
    expect(readdirSync(state).sort()).toEqual(stateBefore);
    // The hint after a plain restore names the state folder it was run with.
    process.env.KEEL_CONFIG_DIR = shell;
    expect(await run()).toBe(0);
    expect(said.join("\n")).toContain(`--state-dir ${state} --config=${made}`);
  } finally {
    console.log = log;
    console.error = error;
    process.env.KEEL_CONFIG_DIR = kept;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a backup carries uploaded files and a restore reads as the backup did", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    setAttachmentsRoot(src.stateDir);
    const bytes = new TextEncoder().encode("depot ledger 7781");
    const ref = saveAttachment(bytes, "note.txt", "text/plain");
    const s = src.createSession({ model: "p:m", workspace: root });
    src.append(s.id, "user", { text: "read it", attachments: [ref] });
    src.append(s.id, "user", { text: "again", attachments: [ref] });
    const b = await new Storage(src, {} as any, new Bus(), {} as any).backup("test");
    // A settings file written after the backup does not survive its restore.
    writeFileSync(join(src.stateDir, "settings.json"), JSON.stringify({ archive: { archive_idle_days: 99 } }));
    src.db.close();

    const dst = join(root, "dst");
    const r = restore(dst, b.path);
    setAttachmentsRoot(dst);
    const path = attachmentPath(ref.id)!;
    expect(createHash("sha256").update(readFileSync(path)).digest("hex")).toBe(ref.id);
    restore(join(root, "src"), b.path);
    expect(existsSync(join(root, "src", "settings.json"))).toBe(false);
    expect(r.ok).toBe(true);

    writeFileSync(join(b.path, "attachments", ref.id, "note.txt"), "other");
    expect(verify(b.path).ok).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore replaces an uploaded file an earlier restore left cut, and backups made after it restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    setAttachmentsRoot(src.stateDir);
    const bytes = new TextEncoder().encode("depot ledger 7781 ".repeat(400));
    const ref = saveAttachment(bytes, "note.txt", "text/plain");
    const s = src.createSession({ model: "p:m", workspace: root });
    src.append(s.id, "user", { text: "read it", attachments: [ref] });
    const b = await new Storage(src, {} as any, new Bus(), {} as any).backup("test");
    src.db.close();
    const dst = join(root, "dst"), file = join(dst, "attachments", ref.id, "note.txt");
    // The copy fails: no file has the content's name, and nothing is left on its way in.
    fault = (to) => to.includes("/attachments/");
    expect(() => restore(dst, b.path)).toThrow("the restore failed and the state is as it was");
    fault = null;
    expect([existsSync(file), readdirSync(join(dst, "attachments", ".tmp"))]).toEqual([false, []]);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, bytes.slice(0, 10));
    expect(restore(dst, b.path).ok).toBe(true);
    expect(hashFile(file)).toBe(ref.id);
    expect(readdirSync(join(dst, "attachments", ".tmp"))).toEqual([]);
    // A whole one is left as it is.
    const ino = statSync(file).ino;
    restore(dst, b.path);
    expect(statSync(file).ino).toBe(ino);
    const back = new Store(dst);
    const again = await new Storage(back, {} as any, new Bus(), {} as any).backup("after");
    back.db.close();
    expect(restore(join(root, "dst2"), again.path).ok).toBe(true);
  } finally {
    fault = null;
    rmSync(root, { recursive: true, force: true });
  }
});

// A file of several chunks: the same hash as reading it whole gives, no read
// larger than a chunk; a backup carries it, and a byte changed at its very end
// (in the last chunk) fails the check.
test("a large file is hashed a chunk at a time, and a change at its end is caught", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const bytes = Buffer.alloc(3 * HASH_CHUNK + 4321);
    for (let i = 0; i + 4 <= bytes.length; i += 4) bytes.writeUInt32LE((i * 2654435761) >>> 0, i);
    const whole = createHash("sha256").update(bytes).digest("hex");
    const file = join(root, "big.bin");
    writeFileSync(file, bytes);
    const reads: number[] = [];
    const counted = ((fd: number, buf: Uint8Array, off: number, len: number, pos: null) => { const n = readSync(fd, buf, off, len, pos); reads.push(len); return n; }) as typeof readSync;
    expect(hashFile(file, counted)).toBe(whole);
    expect(Math.max(...reads)).toBe(HASH_CHUNK);
    expect(reads.length).toBe(5); // four chunks and the read that finds the end
    writeFileSync(join(root, "empty"), "");
    expect(hashFile(join(root, "empty"))).toBe(createHash("sha256").update("").digest("hex"));

    const src = new Store(join(root, "src"));
    setAttachmentsRoot(src.stateDir);
    const ref = saveAttachment(bytes, "big.bin", "application/octet-stream");
    expect(ref.id).toBe(whole);
    const s = src.createSession({ model: "p:m", workspace: root });
    src.append(s.id, "user", { text: "read it", attachments: [ref] });
    const b = await new Storage(src, {} as any, new Bus(), {} as any).backup("test");
    const m = JSON.parse(readFileSync(join(b.path, "manifest.json"), "utf8")) as { files: { name: string; sha256: string; bytes: number }[] };
    expect(m.files.find((f) => f.name === `attachments/${whole}/big.bin`)).toEqual({ name: `attachments/${whole}/big.bin`, bytes: bytes.length, sha256: whole });
    expect(m.files.find((f) => f.name === "keel.db.zst")!.sha256).toBe(createHash("sha256").update(readFileSync(join(b.path, "keel.db.zst"))).digest("hex"));
    expect(verify(b.path).ok).toBe(true);
    src.db.close();
    const dst = join(root, "dst");
    expect(restore(dst, b.path).ok).toBe(true);
    setAttachmentsRoot(dst);
    expect(hashFile(attachmentPath(ref.id)!)).toBe(whole);

    // The last byte of the copy changes (its own file: the backup's is a hard link of the store's).
    const kept = join(b.path, "attachments", whole, "big.bin");
    const changed = Buffer.from(bytes);
    changed[changed.length - 1]! ^= 1;
    rmSync(kept);
    writeFileSync(kept, changed);
    const bad = verify(b.path);
    expect(bad).toEqual({ ok: false, why: `attachments/${whole}/big.bin changed since the backup was made` });
    expect(() => restore(join(root, "dst2"), b.path)).toThrow("changed since the backup was made");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable manifest is listed beside the others, not instead of them", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const names = [(await storage.backup("a")).name, (await storage.backup("b")).name, (await storage.backup("c")).name];
    writeFileSync(join(src.stateDir, "backups", names[1]!, "manifest.json"), '{"created_ms": 1,');
    const list = storage.backups();
    expect(list.map((b) => b.name)).toEqual([...names].reverse());
    expect(list[1]!.unreadable).toContain("manifest.json");
    expect(list[0]!.unreadable).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The report's total is what du says of the state folder, whatever is in
// it: a session's memory transcript, an upload, a folder no kind names. A
// report a minute old is measured again when asked for.
test("the storage report adds up to du of the state folder and is measured again after a minute", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-storage-"));
  try {
    const src = new Store(join(root, "s"));
    src.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    src.append(s.id, "user", { text: "x".repeat(20_000) });
    const put = (rel: string, bytes: number) => { mkdirSync(join(src.stateDir, rel, ".."), { recursive: true }); writeFileSync(join(src.stateDir, rel), "y".repeat(bytes)); };
    put(`transcripts/${s.id}.jsonl`, 300_000);
    put(`spill/${s.id}/out.txt`, 50_000);
    put("attachments/" + "a".repeat(64) + "/shot.png", 70_000);
    put("artifacts/report.md", 9_000);
    put("some-new-folder/data.bin", 40_000);
    put("listing.json", 11_000);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const du = () => Number(Bun.spawnSync(["du", "-sb", src.stateDir]).stdout.toString().split("\t")[0]);
    const r = await storage.report();
    expect(Math.abs(r.total_bytes - du()) / du()).toBeLessThan(0.01);
    // Each kind is its files (and, with an older du, a few kilobytes for its folders).
    const near = (n: number, want: number) => n >= want && n <= want + 3 * 4096;
    expect([near(r.memory_transcripts_bytes, 300_000), near(r.uploads_bytes, 70_000), near(r.artifacts_bytes, 9_000), near(r.spilled_output_bytes, 50_000)]).toEqual([true, true, true, true]);
    expect(r.other_bytes).toBeGreaterThanOrEqual(51_000);
    // Every byte is in one row: the kinds, the database and the rest.
    const kinds = r.spilled_output_bytes + r.checkpoints_bytes + r.worktrees_bytes + r.reports_bytes + r.backups_bytes + r.plugins_bytes + r.memory_transcripts_bytes + r.uploads_bytes + r.artifacts_bytes + r.logs_bytes;
    expect(r.database_bytes + kinds + r.other_bytes).toBe(r.total_bytes);

    // Asked again at once: the same report. A minute later: what is on disk
    // now, with one du run and no read of the events (that read takes seconds
    // on a large store, and is made again only when asked for).
    put(`transcripts/${s.id}-2.jsonl`, 100_000);
    src.append(s.id, "user", { text: "z".repeat(30_000) });
    expect((await storage.report()).total_bytes).toBe(r.total_bytes);
    (storage as any).last.measured_ms -= REPORT_MAX_AGE_MS;
    const sql: string[] = [];
    const query = src.db.query.bind(src.db), prepare = src.db.prepare.bind(src.db);
    src.db.query = ((q: string) => (sql.push(q), query(q))) as typeof src.db.query;
    src.db.prepare = ((q: string) => (sql.push(q), prepare(q))) as typeof src.db.prepare;
    const later = await storage.report();
    expect(sql.filter((q) => q.includes("FROM events"))).toEqual([]);
    expect(near(later.memory_transcripts_bytes, 400_000)).toBe(true);
    expect(Math.abs(later.total_bytes - du()) / du()).toBeLessThan(0.01);
    expect(later.sessions.transcript_bytes).toBe(r.sessions.transcript_bytes);
    const asked = await storage.report(true);
    expect(sql.filter((q) => q.includes("FROM events")).length).toBeGreaterThan(0);
    expect(asked.sessions.transcript_bytes).toBeGreaterThan(r.sessions.transcript_bytes + 30_000);
    src.db.query = query as typeof src.db.query;
    src.db.prepare = prepare as typeof src.db.prepare;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A caller not shown the sessions another harness runs (a linked machine, a session's command) is told the
// counts and sizes of Keel's own sessions only.
test("the storage report measures with a du that has no -b, and fails with its reason when du gives no sizes", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-du-"));
  const spawn = Bun.spawn, platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    // As the du of macOS: -b is no option of it.
    const real = Bun.which("du")!;
    writeFileSync(join(root, "du"), `#!/bin/sh\nfor a in "$@"; do case "$a" in --) break;; -*b*) echo "du: invalid option -- b" >&2; exit 64;; esac; done\nexec ${real} "$@"\n`, { mode: 0o755 });
    (Bun as any).spawn = (cmd: string[], o: any) => spawn(cmd[0] === "du" ? [join(root, "du"), ...cmd.slice(1)] : cmd, o);
    const store = new Store(join(root, "s"));
    mkdirSync(join(store.stateDir, "logs"));
    writeFileSync(join(store.stateDir, "logs/a.log"), "x".repeat(300_000));
    const storage = new Storage(store, {} as any, new Bus(), { capture: () => {} } as any);
    store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    if (platform.value !== "darwin") await expect(storage.report(true)).rejects.toThrow("du: invalid option -- b");
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    const r = await storage.report(true);
    expect(r.logs_bytes).toBeGreaterThanOrEqual(300_000);
    expect(r.logs_bytes).toBeLessThan(400_000);
    expect(r.total_bytes).toBeGreaterThan(r.logs_bytes);
    store.db.close();
  } finally {
    Object.defineProperty(process, "platform", platform);
    (Bun as any).spawn = spawn;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the storage report counts an outside session for the owner only", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-storage-outside-"));
  try {
    const src = new Store(join(root, "s"));
    src.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const mine = src.createSession({ model: "p:m", workspace: root, title: "mine" });
    src.append(mine.id, "user", { text: "x".repeat(1_000) });
    const out = src.createSession({ model: "p:m", workspace: root, title: "elsewhere" });
    src.updateSession(out.id, { outside: { harness: "claude", source_id: "src-1", state: "done", since: 1, files: 0, failures: 0 } });
    src.append(out.id, "user", { text: "y".repeat(5_000) });
    const r = await new Storage(src, {} as any, new Bus(), {} as any).report();
    expect(shownReport(r, true).sessions.count).toBe(2);
    const blind = shownReport(r, false);
    expect(blind.sessions.count).toBe(1);
    expect(blind.sessions.transcript_bytes).toBeLessThan(5_000);
    expect(blind.by_session.map((s) => s.id)).toEqual([mine.id]);
    expect(JSON.stringify(blind)).not.toContain(out.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup skips a family whose subagent started working after the list", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-cleanup-"));
  try {
    const store = new Store(join(root, "s"));
    store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const p = store.createSession({ model: "p:m", workspace: root, title: "parent" });
    const c = store.createSession({ model: "p:m", workspace: root, title: "child" });
    const old = Date.now() - 40 * 86_400_000;
    store.db.run("UPDATE sessions SET archived = 1, updated = ? WHERE id = ?", [old, p.id]);
    store.db.run("UPDATE sessions SET parent_id = ?, updated = ? WHERE id = ?", [p.id, old, c.id]);
    const removed: string[] = [];
    const storage = new Storage(store, { isRunning: () => false, interrupt: async () => {} } as any, new Bus(), {} as any);
    storage.removeSession = async (id: string) => void removed.push(id);
    const list = storage.candidates(30);
    expect(list[0]!.subagents.map((s) => s.title)).toEqual(["child"]);
    store.db.run("UPDATE sessions SET phase = 'working', updated = ? WHERE id = ?", [Date.now(), c.id]);
    const r = await storage.cleanup(30, list);
    expect(removed).toEqual([]);
    expect(r.skipped[0]!.why).toContain("child");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup leaves a session the owner took up while the ones before it were deleted, or while its commands were stopped", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-cleanup-"));
  try {
    const store = new Store(join(root, "s"));
    store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const old = Date.now() - 40 * 86_400_000;
    const ids = ["first", "second", "third"].map((title, i) => {
      const s = store.createSession({ model: "p:m", workspace: root, title });
      store.db.run("UPDATE sessions SET archived = 1, updated = ? WHERE id = ?", [old + i, s.id]);
      return s.id;
    });
    const [first, second, third] = ids as [string, string, string];
    const takeUp = (id: string) => { if (!store.session(id)?.archived) return; store.updateSession(id, { archived: false }); store.append(id, "user", { text: "again" }); };
    // The second is taken up while the first closes; the third while its own commands are being stopped.
    const closing = async (of: string[], work: () => Promise<unknown>) => { if (of[0] === first) takeUp(second); if (of[0] === third) queueMicrotask(() => takeUp(third)); return work(); };
    const storage = new Storage(store, { isRunning: () => false, interrupt: async () => {}, whileClosing: closing } as any, new Bus(), {} as any);
    const r = await storage.cleanup(30, storage.candidates(30));
    expect(r.deleted).toEqual([first]);
    expect(r.skipped).toEqual([{ id: second, why: "no longer archived that long" }, { id: third, why: "no longer archived that long" }]);
    expect([second, third].map((id) => store.events(id).map((e) => e.data.text))).toEqual([["again"], ["again"]]);
    expect(store.session(first)).toBeUndefined();
    store.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an archive policy edited into settings.json by hand that is not days archives and deletes nothing, and is named", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-policy-"));
  try {
    const store = new Store(join(root, "s"));
    store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT REFERENCES sessions(id) ON DELETE CASCADE");
    const old = store.createSession({ model: "p:m", workspace: root, title: "archived" }), idle = store.createSession({ model: "p:m", workspace: root, title: "idle" });
    store.db.run("UPDATE sessions SET archived = 1, updated = ? WHERE id = ?", [Date.now() - 40 * 86_400_000, old.id]);
    store.db.run("UPDATE sessions SET updated = ? WHERE id = ?", [Date.now() - 40 * 86_400_000, idle.id]);
    const captured: string[] = [];
    const storage = new Storage(store, { isRunning: () => false, interrupt: async () => {}, whileClosing: (_: string[], f: () => unknown) => f() } as any, new Bus(), { capture: (_s: string, e: Error) => void captured.push(e.message) } as any);
    const policy = (v: unknown) => {
      writeFileSync(join(store.stateDir, "settings.json"), JSON.stringify({ archive: { archive_idle_days: v, delete_archived_days: v } }));
      loadSettings(store.stateDir, () => {});
      return storage.applyPolicy();
    };
    for (const bad of [-1, 0.5, 0.01, true, "30"]) {
      expect([bad, await policy(bad)]).toEqual([bad, { archived: 0, deleted: 0 }]);
      expect(captured.splice(0)).toEqual(["archive_idle_days", "delete_archived_days"].map((n) => expect.stringContaining(`archive.${n} is ${JSON.stringify(bad)}`)));
    }
    expect(await policy(null)).toEqual({ archived: 0, deleted: 0 });
    expect(captured).toEqual([]);
    expect(await policy(30)).toEqual({ archived: 1, deleted: 1 });
    store.db.close();
  } finally {
    loadSettings(process.env.KEEL_STATE_DIR!, () => {});
    patchSettings({ backup: { recent: 5, days: 0 } });
    rmSync(root, { recursive: true, force: true });
  }
});

// A disk fault for the restore tests: while `fault` is set, putting a file at
// a path it names (a copy or a rename) fails the way a bad disk does.
let fault: ((to: string, from: string) => boolean) | null = null;
const real = { ...fs };
const failing = <F extends (from: any, to: any, ...rest: any[]) => any>(f: F) => ((from: any, to: any, ...rest: any[]) => {
  if (fault?.(String(to), String(from))) throw Object.assign(new Error(`EIO: i/o error, ${String(to)}`), { code: "EIO" });
  return f(from, to, ...rest);
}) as F;
// The process dying: while `dying` is set, removing a path it names stops
// there (nothing after it runs). With "partly", a folder loses its database first.
let dying: ((path: string) => boolean | "partly") | null = null;
const KILLED = "the process was killed";
const rmOrDie: typeof real.rmSync = (path, opts) => {
  const how = dying?.(String(path));
  if (how === "partly") real.rmSync(join(String(path), "keel.db"), { force: true });
  if (how) throw new Error(KILLED);
  return real.rmSync(path, opts);
};
mock.module("node:fs", () => ({ ...real, copyFileSync: failing(real.copyFileSync), renameSync: failing(real.renameSync), rmSync: rmOrDie }));

// A backup holding one session, and a state folder in use holding another,
// with a settings file the backup does not have.
async function backupAndState(root: string) {
  const src = new Store(join(root, "src"));
  src.createSession({ model: "p:m", workspace: root, title: "from the backup" });
  const b = await new Storage(src, {} as any, new Bus(), {} as any).backup("test");
  src.db.close();
  const dst = join(root, "dst");
  const cur = new Store(dst);
  cur.createSession({ model: "p:m", workspace: root, title: "in use" });
  cur.db.close();
  writeFileSync(join(dst, "settings.json"), JSON.stringify({ archive: { archive_idle_days: 7 } }));
  return { backup: b.path, dst };
}
const titles = (db: string) => {
  const d = new Database(db, { readonly: true });
  try { return d.query<{ title: string }, []>("SELECT title FROM sessions ORDER BY title").all().map((r) => r.title); } finally { d.close(); }
};
// What a daemon would open: the sessions and the settings file, and nothing a restore left behind.
const stateOf = (dst: string) => ({
  sessions: existsSync(join(dst, "keel.db")) ? titles(join(dst, "keel.db")) : null,
  settings: existsSync(join(dst, "settings.json")) ? readFileSync(join(dst, "settings.json"), "utf8") : null,
  left: readdirSync(dst).filter((f) => f.startsWith("restore.pending") || f.startsWith(".restore-") || f.startsWith("before-restore-")),
});
const IN_USE = { sessions: ["in use"], settings: JSON.stringify({ archive: { archive_idle_days: 7 } }), left: [] };

// A restore refuses a backup whose database does not hold what its manifest counts. The check the
// daemon makes of a backup after it is made compares the same, so such a backup is never called whole.
test("the deep check of a backup refuses what a restore would refuse: counts that are not the database's", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-verify-"));
  try {
    const { backup, dst } = await backupAndState(root);
    const before = verify(backup, true);
    expect(before).toEqual({ ok: true, sessions: 1, events: before.ok ? before.events : -1 });
    // The manifest counts four events more than the database holds (a count taken at a later moment than the bytes).
    const mf = join(backup, "manifest.json");
    const m = JSON.parse(readFileSync(mf, "utf8"));
    writeFileSync(mf, JSON.stringify({ ...m, events: m.events + 4 }));
    const said = `it holds 1 sessions and ${m.events} events, its manifest says 1 and ${m.events + 4}`;
    // The routine check reads the bytes back to their hash and writes nothing: it does not see it.
    expect(verify(backup).ok).toBe(true);
    // The check a restore would make (the daemon makes it of the newest backup once a day) does.
    expect(verify(backup, true)).toEqual({ ok: false, why: said });
    expect(() => restore(dst, backup)).toThrow(said);
    // Nothing is left beside the backups by the check.
    expect(readdirSync(join(backup, "..")).filter((f) => f.startsWith(".check-"))).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore that fails while the backup goes in leaves the state as it was, and the retry restores", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
  try {
    const { backup, dst } = await backupAndState(root);
    // The fault: the backup's database cannot be put in place (the one in use can be moved back).
    fault = (to, from) => to === join(dst, "keel.db") && !from.includes("before-restore-");
    let failed: Error | undefined;
    try { restore(dst, backup); } catch (e) { failed = e as Error; }
    fault = null;
    expect(stateOf(dst)).toEqual(IN_USE);
    expect(failed?.message).toContain("the restore failed and the state is as it was: EIO");

    const r = restore(dst, backup);
    expect(r.ok).toBe(true);
    const now = stateOf(dst);
    expect(now).toMatchObject({ sessions: ["from the backup"], settings: null });
    // What it replaced is kept beside it, whole.
    expect(now.left).toEqual([r.aside.slice(dst.length + 1)]);
    expect(titles(join(r.aside, "keel.db"))).toEqual(["in use"]);
    expect(readFileSync(join(r.aside, "settings.json"), "utf8")).toBe(IN_USE.settings);
  } finally {
    fault = null;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore cut in the middle of its swap is undone before the state is used again", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
  try {
    const { backup, dst } = await backupAndState(root);
    // The disk goes away in the middle: the database cannot be put in place,
    // and nothing can be moved back either.
    let gone = false;
    fault = (to) => gone || (gone = to === join(dst, "keel.db"));
    expect(() => restore(dst, backup)).toThrow("could not be undone now");
    fault = null;
    // In the middle: the database in use was moved aside and nothing took its place.
    expect(stateOf(dst).sessions).toBeNull();

    expect(undoCutRestore(dst)).toBe("undone");
    expect(stateOf(dst)).toEqual(IN_USE);
    expect(undoCutRestore(dst)).toBe(false);

    // A restore begins by undoing one that was cut.
    gone = false;
    fault = (to) => gone || (gone = to === join(dst, "keel.db"));
    expect(() => restore(dst, backup)).toThrow("could not be undone now");
    fault = null;
    const r = restore(dst, backup);
    expect(stateOf(dst)).toMatchObject({ sessions: ["from the backup"], settings: null, left: [r.aside.slice(dst.length + 1)] });
    expect(titles(join(r.aside, "keel.db"))).toEqual(["in use"]);
  } finally {
    fault = null;
    rmSync(root, { recursive: true, force: true });
  }
});

// The two whole states a restore may leave: the one in use, or the backup.
const FROM_BACKUP = { sessions: ["from the backup"], settings: null };
const whole = (dst: string) => {
  const now = stateOf(dst);
  return now.sessions?.[0] === "in use" ? expect(now).toMatchObject({ sessions: IN_USE.sessions, settings: IN_USE.settings }) : expect(now).toMatchObject(FROM_BACKUP);
};

test("a restore killed while it tidies up leaves a state that opens, the old one or the backup", async () => {
  // Its swap is done; the process dies at one of the two things it removes after it.
  for (const victim of ["restore.pending", ".restore-"]) {
    const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
    try {
      const { backup, dst } = await backupAndState(root);
      dying = (path) => path.startsWith(join(dst, victim));
      expect(() => restore(dst, backup)).toThrow(KILLED);
      dying = null;
      // What the next start of the daemon does before it opens the database.
      undoCutRestore(dst);
      whole(dst);
      new Store(dst).db.close();
      // And the next restore: the backup is in, nothing of the cut one is left.
      const r = restore(dst, backup);
      expect(stateOf(dst)).toMatchObject(FROM_BACKUP);
      expect(readdirSync(dst).filter((f) => f.startsWith("restore.pending") || f.startsWith(".restore-"))).toEqual([]);
      expect(existsSync(join(r.aside, "keel.db"))).toBe(true);
    } finally {
      dying = null;
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("an undo killed while it removes the staged copy does not cost the database in use", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
  try {
    const { backup, dst } = await backupAndState(root);
    // The restore is cut in its swap and cannot undo it.
    let gone = false;
    fault = (to) => gone || (gone = to === join(dst, "keel.db"));
    expect(() => restore(dst, backup)).toThrow("could not be undone now");
    fault = null;
    // The undo puts everything back and dies removing the staged copy, its database already gone.
    dying = (path) => (path.startsWith(join(dst, ".restore-")) ? "partly" : false);
    expect(() => undoCutRestore(dst)).toThrow(KILLED);
    dying = null;
    // The next start: nothing to undo, and the state is the one in use.
    expect(undoCutRestore(dst)).toBe(false);
    expect(stateOf(dst)).toEqual(IN_USE);
    new Store(dst).db.close();
  } finally {
    fault = null;
    dying = null;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restore.pending that cannot be read moves nothing and is said plainly", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
  try {
    const { backup, dst } = await backupAndState(root);
    for (const bad of ["", "{", JSON.stringify({ aside: "before-restore-x", stage: ".restore-x.partial", moves: [["keel.db", "../elsewhere/keel.db"]] })]) {
      writeFileSync(join(dst, "restore.pending"), bad);
      expect(undoCutRestore(dst)).toBe("unreadable");
      expect(stateOf(dst)).toEqual({ ...IN_USE, left: ["restore.pending.unreadable"] });
    }
    // A restore that meets one says so and changes nothing; the next one restores.
    writeFileSync(join(dst, "restore.pending"), "");
    expect(() => restore(dst, backup)).toThrow("could not be read, so nothing was changed");
    expect(stateOf(dst)).toMatchObject({ sessions: IN_USE.sessions, settings: IN_USE.settings });
    restore(dst, backup);
    expect(stateOf(dst)).toMatchObject(FROM_BACKUP);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a command that opens the state by itself does not make an empty database in a cut restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-restore-"));
  const log = console.log;
  try {
    const { backup, dst } = await backupAndState(root);
    let gone = false;
    fault = (to) => gone || (gone = to === join(dst, "keel.db"));
    expect(() => restore(dst, backup)).toThrow("could not be undone now");
    fault = null;
    expect(stateOf(dst).sessions).toBeNull();
    // keel devices: the cut restore is undone first, and the database is the one in use.
    console.log = () => {};
    expect(await mobileCommands.devices(["--state-dir", dst])).toBe(0);
    expect(stateOf(dst)).toEqual(IN_USE);
  } finally {
    console.log = log;
    fault = null;
    rmSync(root, { recursive: true, force: true });
  }
});

// A delta is given its name on a cheap check; what that check cannot see is
// found by the later one. Whatever it finds, a backup known whole must exist
// again at once, nothing more may be built on the full backup the failure
// was found on, and a delta of a store that fails SQLite's check is never
// called whole.
test("a delta that fails its later check: a full backup is made at once, and nothing more is built on that full backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest();
  const manifestOf = (dir: string) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const world = (name: string) => {
    const src = new Store(join(root, name));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (n: number) => src.db.transaction(() => { for (let i = 0; i < n; i++) src.append(s.id, "user", { text: `${name} ${i} `.padEnd(16) + "x".repeat(3000) }); })();
    say(400);
    const captured: string[] = [];
    const storage = new Storage(src, {} as any, new Bus(), { capture: (_s: string, e: Error) => void captured.push(e.message) } as any);
    return { src, say, storage, captured };
  };
  try {
    // 1. A delta whose file is damaged after it was made, beside one that is whole.
    {
      const { src, say, storage, captured } = world("damaged-delta");
      const full = await storage.backup("full");
      say(3);
      const good = await storage.backup("good delta");
      expect(await storage.checkBackups()).toEqual({ checked: 1, failed: [], store_ok: true });
      say(3);
      const bad = await storage.backup("bad delta");
      const z = Buffer.from(readFileSync(join(bad.path, "keel.db.delta.zst")));
      z[z.length >> 1]! ^= 1;
      writeFileSync(join(bad.path, "keel.db.delta.zst"), z);
      const found = await storage.checkBackups();
      expect([found.checked, found.failed, found.store_ok, found.full?.startsWith("keel-")]).toEqual([1, [bad.name], true, true]);
      // The full backup read back whole in the worker: it is not what is damaged, and stays unmarked; the delta checked before stays whole.
      expect(storage.backups().map((b) => [b.reason, b.kind, b.checked, !!b.failed, !!b.newest_whole])).toEqual([
        ["after a backup failed its check", "full", "whole", false, true], ["bad delta", "delta", "pages", true, false], ["good delta", "delta", "whole", false, false], ["full", "full", "whole", false, false],
      ]);
      expect(captured).toEqual([expect.stringContaining(`the backup ${bad.name} does not read back`)]);
      expect(captured[0]).toContain(`A full backup was made now: ${found.full}.`);
      // Without the new one, a delta would not be made on the old full backup either: one of its deltas failed.
      rmSync(join(src.stateDir, "backups", found.full!), { recursive: true });
      say(3);
      const next = await storage.backup("next");
      expect([next.kind, verify(next.path).ok]).toEqual(["full", true]);
      // A later check with nothing wrong reports nothing more.
      expect(await storage.checkBackups()).toEqual({ checked: 0, failed: [], store_ok: null });
      expect(captured.length).toBe(1);
      src.db.close();
    }

    // 2. The full backup's page hashes name the new content of a page that changed: the delta leaves that page out.
    {
      const { src, say, storage, captured } = world("hidden-page");
      const full = await storage.backup("full");
      say(40);
      src.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      const fm = manifestOf(full.path);
      const size = fm.database.page_size as number;
      const now = readFileSync(join(src.stateDir, "keel.db"));
      const idx = Buffer.from(readFileSync(join(full.path, "keel.db.pages")));
      const changed: number[] = [];
      for (let p = 1; p < Math.min(now.length / size, fm.database.pages); p++) if (sha(now.subarray(p * size, (p + 1) * size)).compare(idx, p * 16, p * 16 + 16, 0, 16) !== 0) changed.push(p);
      expect(changed.length).toBeGreaterThan(0);
      const hidden = changed[changed.length >> 1]!;
      sha(now.subarray(hidden * size, (hidden + 1) * size)).copy(idx, hidden * 16, 0, 16);
      writeFileSync(join(full.path, "keel.db.pages"), idx);
      fm.files.find((f: any) => f.name === "keel.db.pages").sha256 = sha(idx).toString("hex");
      writeFileSync(join(full.path, "manifest.json"), JSON.stringify(fm, null, 2));
      // It gets its name (every page it holds is right), and does not read back whole.
      const missed = await storage.backup("misses a page");
      expect([missed.kind, missed.checked, verify(missed.path).ok]).toEqual(["delta", "pages", false]);
      const found = await storage.checkBackups();
      expect(found).toMatchObject({ checked: 1, failed: [missed.name], store_ok: true });
      expect(captured.length).toBe(1);
      // Every backup after it is read over the new full backup and reads back: none on the full backup with the wrong hashes.
      for (let i = 0; i < 3; i++) {
        say(5);
        const b = await storage.backup(`next ${i}`);
        expect([b.kind, b.base, verify(b.path).ok]).toEqual(["delta", found.full!, true]);
        expect(await storage.checkBackups()).toEqual({ checked: 1, failed: [], store_ok: true });
      }
      expect(captured.length).toBe(1);
      expect(storage.backups().find((b) => b.newest_whole)?.reason).toBe("next 2");
      src.db.close();
    }

    // 3. The store itself fails SQLite's check (a damaged index leaf) when a delta is made of it.
    {
      const { src, say, storage: before } = world("damaged-store");
      const full = await before.backup("full");
      say(20);
      src.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      const index = src.db.query<{ name: string; rootpage: number }, []>("SELECT name, rootpage FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'events' ORDER BY name LIMIT 1").get()!;
      const size = src.db.query<{ page_size: number }, []>("PRAGMA page_size").get()!.page_size;
      const dir = src.stateDir;
      src.db.close();
      const fd = fs.openSync(join(dir, "keel.db"), "r+");
      const page = (n: number) => { const b = Buffer.alloc(size); fs.readSync(fd, b, 0, size, (n - 1) * size); return b; };
      let pn = index.rootpage, pg = page(pn);
      while (pg[0] === 0x02) { pn = pg.readUInt32BE(pg.readUInt16BE(12)); pg = page(pn); }
      const cell = pg.readUInt16BE(8);
      for (let i = 0; i < 12; i++) pg[cell + 6 + i]! ^= 0x5a;
      fs.writeSync(fd, pg, 0, size, (pn - 1) * size);
      fs.closeSync(fd);
      const store = new Store(dir);
      expect(store.db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()!.integrity_check).not.toBe("ok");
      const captured: string[] = [];
      const storage = new Storage(store, {} as any, new Bus(), { capture: (_s: string, e: Error) => void captured.push(e.message) } as any);
      const delta = await storage.backup("of a damaged store");
      expect([delta.kind, delta.base, delta.checked]).toEqual(["delta", full.name, "pages"]);
      // The later check: the delta is marked with the store's failure, never called whole, and the store is named in Errors once.
      expect(await storage.checkBackups()).toEqual({ checked: 1, failed: [delta.name], store_ok: false });
      const listed = storage.backups().find((b) => b.name === delta.name)!;
      expect(listed.checked).toBe("pages");
      expect(listed.failed).toContain("the database did not pass SQLite's check when this backup was checked");
      expect(storage.backups().map((b) => [b.reason, !!b.newest_whole])).toEqual([["of a damaged store", false], ["full", true]]);
      expect(captured).toEqual([expect.stringContaining("the database did not pass SQLite's integrity check")]);
      expect(captured[0]).toContain(`The backup ${delta.name} holds its pages as they were and may hold the damage`);
      // No full backup was tried, and the next one is a full one, which is refused.
      expect(await storage.backup("next").then((b) => b.kind, (e: Error) => e.message)).toContain("the database did not check out");
      // (The day's check of the newest backup still known whole, the full one: as a restore would take it, and it is. The store's damage is not held against it.)
      expect(await storage.checkBackups(true)).toEqual({ checked: 1, failed: [], store_ok: null });
      expect(storage.backups().map((b) => [b.reason, !!b.newest_whole])).toEqual([["of a damaged store", false], ["full", true]]);
      expect(await storage.checkBackups()).toEqual({ checked: 0, failed: [], store_ok: null });
      expect(captured.length).toBe(1);
      store.db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// The later check never holds a restart up: a backup asked for while it runs
// ends its worker (what it had found is kept), one asked for before it
// began goes first, and the check is asked for again. A start that finds
// backups an earlier process left unchecked checks them soon.
test("a backup asked for while the later check runs ends the check, which is scheduled again", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (n: number) => src.db.transaction(() => { for (let i = 0; i < n; i++) src.append(s.id, "user", { text: `e ${i} `.padEnd(16) + "x".repeat(3000) }); })();
    say(6000); // about 20 MB: the check takes long enough to be met while it runs
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const timer = () => (storage as any).checkTimer as ReturnType<typeof setTimeout> | undefined;
    await storage.backup("full");
    // The day's check is owed (the newest backup was never read as a restore would take it): a start asks for it.
    storage.checkLeft();
    expect(timer()).toBeDefined();
    clearTimeout(timer());
    (storage as any).checkTimer = undefined;
    expect(await storage.checkBackups(true)).toEqual({ checked: 1, failed: [], store_ok: null });
    // Nothing left unchecked, and the day's check made: a start schedules no check.
    storage.checkLeft();
    expect(timer()).toBeUndefined();
    say(3);
    const delta = await storage.backup("delta");
    expect(timer()).toBeUndefined();

    // While it runs: ended, and the backup does not wait for it.
    const check = storage.checkBackups();
    for (let i = 0; i < 2000 && !(storage as any).cancelCheck; i++) await new Promise((r) => setTimeout(r, 1));
    expect((storage as any).cancelCheck).toBeDefined();
    say(3);
    const made = await storage.backup("asked while it checks");
    expect(await check).toMatchObject({ failed: [], store_ok: null, cut: true });
    expect(made.kind).toBe("delta");
    expect(timer()).toBeDefined(); // asked for again
    clearTimeout(timer());
    (storage as any).checkTimer = undefined;

    // Before it began (it waits behind a backup): the next backup goes first.
    say(3);
    const first = storage.backup("first");
    const queued = storage.checkBackups();
    const second = storage.backup("second");
    expect(await queued).toEqual({ checked: 0, failed: [], store_ok: null, cut: true });
    await Promise.all([first, second]);
    expect(timer()).toBeDefined();

    // Left alone, it checks every one of them.
    expect(await storage.checkBackups()).toEqual({ checked: 4, failed: [], store_ok: true });
    expect(storage.backups().map((b) => b.checked)).toEqual(["whole", "whole", "whole", "whole", "whole"]);

    // A start (another Storage on the same state) that finds one unchecked asks for the check; one that finds none does not.
    storage.stopChecks();
    expect(timer()).toBeUndefined();
    rmSync(join(delta.path, "checked.json"));
    const started = new Storage(src, {} as any, new Bus(), {} as any);
    started.checkLeft();
    expect((started as any).checkTimer).toBeDefined();
    started.stopChecks();

    // The day's check as a restore would take it, cut by a backup: it is not begun again within the
    // hour, however many backups are made meanwhile (each would write the store's size once more).
    setSystemTime(new Date(Date.now() + 25 * 3_600_000));
    try {
      const day = new Storage(src, {} as any, new Bus(), {} as any);
      const begun = day.checkBackups(true);
      for (let i = 0; i < 2000 && !(day as any).cancelCheck; i++) await new Promise((r) => setTimeout(r, 1));
      say(3);
      const newest = await day.backup("asked while the day's check runs");
      expect(await begun).toMatchObject({ cut: true });
      clearTimeout((day as any).checkTimer);
      const next = await day.checkBackups(true);
      expect(next.failed).toEqual([]);
      // The newest was read to its hash (it waited to be called whole), and not written out a second time.
      expect(JSON.parse(readFileSync(join(newest.path, "checked.json"), "utf8")).deep_ms).toBeUndefined();
      // An hour later it is.
      setSystemTime(new Date(Date.now() + 3_700_000));
      expect((await day.checkBackups(true)).failed).toEqual([]);
      expect(JSON.parse(readFileSync(join(newest.path, "checked.json"), "utf8")).deep_ms).toBeGreaterThan(0);
      day.stopChecks();
    } finally {
      setSystemTime();
    }
    src.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

// The day's check reads backups that were known whole: each kept backup's hash again in turn, one a
// day. A file that went bad on the disk after its backup was checked is found then, not at a restore.
test("the day's check reads every kept backup again in turn, and finds one that went bad on the disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (n: number) => src.db.transaction(() => { for (let i = 0; i < n; i++) src.append(s.id, "user", { text: `e ${i} `.padEnd(16) + "x".repeat(3000) }); })();
    say(300);
    const captured: string[] = [];
    const storage = new Storage(src, {} as any, new Bus(), { capture: (_s: string, e: Error) => void captured.push(e.message) } as any);
    const full = await storage.backup("full");
    say(3);
    const one = await storage.backup("delta one");
    say(3);
    const two = await storage.backup("delta two");
    const stamp = (b: { path: string }) => JSON.parse(readFileSync(join(b.path, "checked.json"), "utf8"));
    // The later check calls both deltas whole. The day's check: the backup read longest ago (the full
    // one) to its hash again, and the newest as a restore would take it.
    expect(await storage.checkBackups()).toEqual({ checked: 2, failed: [], store_ok: true });
    expect(await storage.checkBackups(true)).toEqual({ checked: 2, failed: [], store_ok: null });
    expect([stamp(full).again_ms > 0, stamp(two).deep_ms > 0, stamp(one).again_ms, stamp(one).deep_ms]).toEqual([true, true, undefined, undefined]);
    // One byte goes bad in a backup that was checked and called whole.
    const z = Buffer.from(readFileSync(join(one.path, "keel.db.delta.zst")));
    z[z.length >> 1]! ^= 1;
    writeFileSync(join(one.path, "keel.db.delta.zst"), z);
    // Not looked at again the same day; the next day it is its turn.
    expect(await storage.checkBackups(true)).toEqual({ checked: 0, failed: [], store_ok: null });
    expect(storage.backups().find((b) => b.name === one.name)).toMatchObject({ checked: "whole" });
    setSystemTime(new Date(Date.now() + 25 * 3_600_000));
    try {
      const found = await storage.checkBackups(true);
      expect([found.checked, found.failed, found.full?.startsWith("keel-")]).toEqual([2, [one.name], true]);
      expect(storage.backups().find((b) => b.name === one.name)!.failed).toBeDefined();
      // (A backup that failed has no stamp of a check it passed.)
      expect([stamp(one).ok, stamp(one).again_ms, stamp(one).deep_ms]).toEqual([false, undefined, undefined]);
      expect(captured).toEqual([expect.stringContaining(`the backup ${one.name} does not read back`)]);
    } finally {
      setSystemTime();
    }
    storage.stopChecks();
    src.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("a restore of a checked backup leaves its check behind: backups of the restored state are checked themselves and restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    for (let i = 0; i < 300; i++) src.append(s.id, "user", { text: "x".repeat(3000) });
    const first = new Storage(src, {} as any, new Bus(), {} as any);
    const b = await first.backup("first");
    await first.checkBackups(true);
    expect(existsSync(join(b.path, "checked.json"))).toBe(true);
    first.stopChecks();
    src.db.close();
    const dst = join(root, "dst");
    restore(dst, b.path);
    expect(existsSync(join(dst, "checked.json"))).toBe(false);

    // A state an earlier keel restored holds the file: it is in no backup made from here on.
    writeFileSync(join(dst, "checked.json"), readFileSync(join(b.path, "checked.json")));
    const back = new Store(dst);
    const storage = new Storage(back, {} as any, new Bus(), {} as any);
    await storage.backup("full");
    back.append(s.id, "user", { text: "more" });
    const delta = await storage.backup("delta");
    expect(existsSync(join(delta.path, "checked.json"))).toBe(false);
    expect(storage.backups().find((x) => x.name === delta.name)).toMatchObject({ kind: "delta", checked: "pages" });
    expect(await storage.checkBackups(true)).toMatchObject({ failed: [], store_ok: true });
    for (const x of storage.backups()) expect(verify(x.path).ok).toBe(true);

    // A backup that carries one from before, listed in its manifest, restores after its own check too.
    const mf = join(delta.path, "manifest.json");
    const m = JSON.parse(readFileSync(mf, "utf8"));
    m.files.push({ name: "checked.json", bytes: 2, sha256: createHash("sha256").update("{}").digest("hex") });
    writeFileSync(mf, JSON.stringify(m));
    expect(restore(join(root, "again"), delta.path).ok).toBe(true);
    storage.stopChecks();
    back.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("the first storage report of a start is answered from the report kept with the store, and its numbers are the full read's", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-storage-report-"));
  try {
    const store = new Store(join(root, "state"));
    // (The column the agents module adds: the report tells a session of an agent from the owner's.)
    if (!store.columnExists("sessions", "parent_id")) store.migrate("ALTER TABLE sessions ADD COLUMN parent_id TEXT");
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const s = store.createSession({ model: "p:m", workspace: root, title: `Session ${i}` });
      ids.push(s.id);
      store.db.transaction(() => { for (let k = 0; k < 50; k++) store.append(s.id, "user", { text: "x".repeat(200 + i * 10 + k) }); })();
    }
    // What a read of every event says, the way the report asks it.
    const scan = () => Object.fromEntries(store.db.query<{ id: string; bytes: number }, []>("SELECT s.id, COALESCE((SELECT SUM(length(e.data)) FROM events e WHERE e.session_id = s.id), 0) AS bytes FROM sessions s").all().map((r) => [r.id, r.bytes]));
    const sizes = (r: { by_session: { id: string; transcript_bytes: number }[] }) => Object.fromEntries(r.by_session.map((x) => [x.id, x.transcript_bytes]));
    const total = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
    const errors = { capture: () => {} } as any;
    const first = new Storage(store, {} as any, new Bus(), errors);
    const whole = await first.report();
    expect(sizes(whole)).toEqual(scan());
    expect(whole.sessions.transcript_bytes).toBe(total(scan()));
    // The events were read for this report: a moment before its sizes on disk were measured.
    expect(whole.measured_ms - whole.scanned_ms).toBeLessThan(5_000);
    expect(whole.scanned_ms).toBeLessThanOrEqual(whole.measured_ms);
    // More is written, and the daemon starts again: its first report does not wait for a read of every event.
    // It carries the sessions as they were read last, and says when that was.
    store.append(ids[0]!, "user", { text: "y".repeat(5000) });
    const reads: string[] = [];
    const sql = store.db.query.bind(store.db), prepare = store.db.prepare.bind(store.db);
    const counted = (make: (...a: any[]) => unknown) => (text: string, ...rest: unknown[]) => { if (/FROM events e WHERE e\.session_id = s\.id\), 0\) AS bytes,/.test(text)) reads.push("events"); return make(text, ...rest); };
    store.db.query = counted(sql) as typeof store.db.query;
    store.db.prepare = counted(prepare) as typeof store.db.prepare;
    const next = new Storage(store, {} as any, new Bus(), errors);
    const kept = await next.report();
    expect(sizes(kept)).toEqual(sizes(whole));
    expect(kept.scanned_ms).toBe(whole.scanned_ms);
    expect(kept.measured_ms).toBeGreaterThanOrEqual(whole.measured_ms);
    // The events are read again behind that answer, once: the report after it has this start's numbers, the full read's.
    for (let i = 0; i < 400 && sizes(await next.report())[ids[0]!] === sizes(whole)[ids[0]!]; i++) await Bun.sleep(10);
    const fresh = await next.report();
    expect(sizes(fresh)).toEqual(scan());
    expect(fresh.sessions.transcript_bytes).toBe(total(scan()));
    expect(fresh.scanned_ms).toBeGreaterThan(whole.scanned_ms);
    expect(reads.length).toBe(1);
    store.db.query = sql as typeof store.db.query;
    store.db.prepare = prepare as typeof store.db.prepare;
    // What is kept is the read of the events alone: the sizes on disk are measured for every report, so the report adds up to the folder as it is.
    expect(Object.keys(JSON.parse(store.db.query<{ value: string }, []>("SELECT value FROM admin_meta WHERE key = 'storage_scan'").get()!.value)).sort()).toEqual(["rows", "scanned_ms"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---- deltas made from what the write-ahead log told ----

const toldOf = (b: { path: string }) => !!manifestOf(b.path).database.told;

// A restart's backup holds the changes since the last full backup and reads
// only those when the log told them; after the log started again with nobody
// reading it, it compares every page. A full backup is never made there: the
// first one is owed to the daemon that starts next. What the log told is
// compared with every page on a schedule, and each backup restores as the
// store was.
test("a restart's backup is a delta, from what the log told when it tells; a full one is owed; each one restores", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const want = new Map<string, string[]>();
    const kept = <B extends object>(b: B): B => { if ("path" in b) want.set((b as any).path, textsOf(src.stateDir)); return b; };
    const backups = () => readdirSync(join(src.stateDir, "backups")).filter((d) => d.startsWith("keel-")).length;

    // No backup yet: a restart does not wait for a copy of everything.
    expect(await storage.backupQuick("before a restart")).toEqual({ owed: "there is no full backup to hold the changes since" });
    expect(storage.owed()).toMatchObject({ why: "there is no full backup to hold the changes since" });
    expect(existsSync(join(src.stateDir, "backups")) ? backups() : 0).toBe(0);
    // The daemon that starts next makes it, and the note goes.
    const full = kept(await storage.backup("after a restart"));
    expect(full).toMatchObject({ kind: "full", checked: "whole" });
    expect(storage.owed()).toBeUndefined();

    // From here a restart's backup holds the pages the log named, and is not read from the whole file.
    say("two");
    const quick = kept(await storage.backupQuick("before a restart")) as any;
    expect(quick).toMatchObject({ kind: "delta", told: true, base: full.name, checked: "pages" });
    const m = manifestOf(quick.path).database;
    expect(m).toMatchObject({ sha256: "", told: true });
    expect(m.pages_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.changed).toBeLessThan(20);
    expect(verify(quick.path)).toMatchObject({ ok: true });

    // The log starts again with nobody reading it (every frame copied, then a write): what changed is not known.
    say("three");
    src.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    say("four");
    // The restart's backup compares every page then, and holds what changed: the store as it stood before the restart.
    const compared = kept(await storage.backupQuick("before a restart")) as any;
    expect([compared.kind, toldOf(compared)]).toEqual(["delta", false]);
    expect(manifestOf(compared.path).database.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(storage.owed()).toBeUndefined();
    expect(backups()).toBe(3);

    // Four in a row from the log (one less than are kept): the next one that may be slow compares, a quick one never does.
    const told: any[] = [];
    for (let i = 0; i < 4; i++) { say(`five ${i}`); told.push(kept(await (i % 2 ? storage.backup(`told ${i}`) : storage.backupQuick(`told ${i}`)))); }
    expect(told.map(toldOf)).toEqual([true, true, true, true]);
    say("six");
    const again = kept(await storage.backupQuick("before a restart")) as any;
    expect(toldOf(again)).toBe(true);
    say("seven");
    const due = kept(await storage.backup("a compare of every page"));
    expect([due.kind, toldOf(due)]).toEqual(["delta", false]);
    say("eight");
    const after = kept(await storage.backup("asked for"));
    expect(toldOf(after)).toBe(true);

    // Every backup that is still kept restores as the store read when it was made.
    const keptNow = storage.backups();
    expect(keptNow.length).toBeGreaterThanOrEqual(5);
    for (const b of keptNow) {
      const dst = join(root, `dst-${b.name}`);
      const r = restore(dst, b.path);
      expect([b.reason, r.ok, textsOf(dst)]).toEqual([b.reason, true, want.get(b.path)!]);
      const d = new Database(join(dst, "keel.db"), { readonly: true });
      try { expect(d.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get()!.integrity_check).toBe("ok"); } finally { d.close(); }
      rmSync(dst, { recursive: true, force: true });
    }
    // A delta made from the log is called whole once it was read back over its full backup.
    expect(await storage.checkBackups()).toMatchObject({ failed: [], store_ok: true });
    expect(storage.backups().find((b) => b.name === after.name)).toMatchObject({ checked: "whole", told: true });
    // A page of it changed on disk: it does not read back.
    const z = join(after.path, "keel.db.delta.zst");
    const bytes = readFileSync(z);
    bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
    writeFileSync(z, bytes);
    expect(verify(after.path).ok).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The log's rows are not taken on trust: pages it did not name are read all
// the same, and a compare says how many it missed. From then on every
// backup compares.
test("a log that did not name a changed page is found out, and nothing more is made from it", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const captured: string[] = [];
    const storage = new Storage(src, {} as any, new Bus(), { capture: (_s: string, e: Error) => captured.push(e.message) } as any);
    const full = await storage.backup("full");
    say("two");
    const before = await storage.backup("told");
    expect(toldOf(before)).toBe(true);
    // The frames of the next changes are read, and their rows lose their pages.
    for (let i = 0; i < 8; i++) say(`three ${i}`);
    logOf(join(src.stateDir, "keel.db")).scan();
    const side = new Database(join(src.stateDir, "log-pages.db"));
    try { expect(side.query("UPDATE rows SET pages = x'' WHERE end = 0").run().changes).toBeGreaterThan(0); } finally { side.close(); }
    // A restart does not get a backup that lacks a page: what the log told does not stand, and every page is compared.
    const made = (await storage.backupQuick("before a restart")) as any;
    expect([made.kind, toldOf(made), made.base]).toEqual(["delta", false, full.name]);
    expect(captured).toEqual([expect.stringContaining(`that changed since the backup ${before.name}`)]);
    expect(captured[0]).toContain("Until the daemon restarts every backup compares every page.");
    const dst = join(root, "dst");
    expect(restore(dst, made.path).ok).toBe(true);
    expect(textsOf(dst)).toEqual(textsOf(src.stateDir));
    // The log is whole again from here, and is still not used.
    say("four");
    // (A full backup is what follows when the changes have outgrown a delta of this small store: owed to a restart, made when asked for.)
    const quick = (await storage.backupQuick("before a restart")) as any;
    expect("owed" in quick || !toldOf(quick)).toBe(true);
    expect(toldOf(await storage.backup("asked for"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A restart that comes while the daemon makes a backup of its own: it waits
// for a compare (seconds) and then makes its own, so the store as it stood
// before the restart is in a backup. It does not wait for the full backup
// owed from the restart before: that one stays owed.
test("a restart waits behind a compare the daemon is making, and not behind the full backup it owes", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const captured: string[] = [];
    const storage = new Storage(src, {} as any, new Bus(), { capture: (_s: string, e: Error) => captured.push(e.message) } as any);
    const later = () => (storage as any).later() as Promise<void>;
    // No backup yet: owed to a restart, and the daemon begins the full one. A restart that comes meanwhile does not wait for it.
    expect(await storage.backupQuick("before a restart")).toMatchObject({ owed: expect.any(String) });
    const full = later();
    expect(await storage.backupQuick("before a restart")).toEqual({ owed: "a full backup was being made when the restart asked for its own" });
    await full;
    expect(storage.backups().map((b) => [b.reason, b.kind])).toEqual([["after a restart", "full"]]);
    expect(storage.owed()).toBeUndefined();
    // Four deltas from the log: a compare is due, and the daemon begins it. A restart waits for it, then makes its own.
    for (let i = 0; i < 4; i++) { say(`two ${i}`); expect(toldOf(await storage.backup(`told ${i}`))).toBe(true); }
    say("three");
    const compare = later();
    const quick = (await storage.backupQuick("before a restart")) as any;
    await compare;
    expect(quick).toMatchObject({ kind: "delta", reason: "before a restart" });
    const list = storage.backups().map((b) => b.reason);
    expect(list.slice(0, 2)).toEqual(["before a restart", "a compare of every page"]);
    expect(captured).toEqual([]);
    const dst = join(root, "dst");
    expect(restore(dst, quick.path).ok).toBe(true);
    expect(textsOf(dst)).toEqual(textsOf(src.stateDir));

    // The changes since the full backup have grown to a large share of the store (here: of a small one): every
    // backup holds all of them again. The daemon makes a full one by itself, and the next backup is small again.
    storage.grownPages = 4;
    say("four");
    const big = await storage.backup("asked for");
    expect([big.kind, toldOf(big)]).toEqual(["delta", true]);
    const before = manifestOf(big.path).database.changed;
    expect(before).toBeGreaterThan(8);
    await later();
    expect(storage.backups()[0]).toMatchObject({ reason: "a new full backup", kind: "full", checked: "whole" });
    say("five");
    const small = await storage.backup("asked for");
    expect(manifestOf(small.path).database).toMatchObject({ kind: "delta", told: true, base: storage.backups()[1]!.name });
    expect(manifestOf(small.path).database.changed).toBeLessThan(before);
    // A restart that comes while that full backup is being made does not wait for it.
    say("six");
    await storage.backup("asked for");
    const due = later();
    await new Promise((r) => setTimeout(r, 0));
    const during = await storage.backupQuick("before a restart");
    await due;
    expect("owed" in during ? during.owed : "made").toMatch(/^(a full backup was being made when the restart asked for its own|made)$/);
    expect(captured).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The delta that has grown is often the one a restart waited on, and the process that made it is gone.
test("the full backup due after a grown delta is made by the daemon that starts next", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    await storage.backup("asked for");
    for (let i = 0; i < 20; i++) say(`two ${i}`);
    storage.grownPages = 4;
    expect(await storage.backupQuick("before a restart")).toMatchObject({ kind: "delta" });
    await storage.checkBackups();

    const started = new Storage(src, {} as any, new Bus(), {} as any);
    started.checkLeft();
    expect((started as any).checkTimer).toBeDefined();
    started.stopChecks();
    (started as any).stopped = false;
    await (started as any).later();
    expect(started.backups().map((b) => [b.reason, b.kind])).toEqual([["a new full backup", "full"], ["before a restart", "delta"], ["asked for", "full"]]);
    // Made once: nothing is due after it.
    await (started as any).later();
    expect(started.backups()).toHaveLength(3);
    src.db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Another program writes to the database while no daemon runs (sqlite3 by hand, a tool that opens the file
// itself), in place, and closes it: its write is copied into the file and its log removed, and nothing in the
// store says so. The file is not as the daemon left it, so the next backup compares every page and holds the
// write. (The daemon's log was followed across it: two backups restored without the write.)
test("a write to the database while no daemon runs is in the next backup, which compares every page", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    const dir = join(root, "src");
    const run = async (outside: boolean) => {
      const src = new Store(dir);
      const s = src.sessions()[0] ?? src.createSession({ model: "p:m", workspace: root, title: "kept" });
      const say = (st: Store, t: string) => st.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
      if (src.events(s.id).length === 0) for (let i = 0; i < 300; i++) say(src, `one ${i}`);
      const storage = new Storage(src, {} as any, new Bus(), {} as any);
      if (!storage.backups().length) await storage.backup("full");
      say(src, `two ${outside}`);
      expect(toldOf(await storage.backup("before the stop"))).toBe(true);
      say(src, `three ${outside}`);
      // The daemon stops: its log is closed as its process exits, and its connection goes.
      src.sealLog();
      src.db.close();
      if (outside) {
        const w = new Database(join(dir, "keel.db"));
        w.exec("PRAGMA journal_mode = WAL");
        expect(w.query("UPDATE events SET data = replace(data, 'one 7 ', 'OUT 7 ') WHERE data LIKE '%one 7 %'").run().changes).toBe(1);
        w.query("UPDATE sessions SET title = 'changed outside' WHERE id = ?").run(s.id);
        w.close();
      }
      // The next daemon.
      const next = new Store(dir);
      say(next, `four ${outside}`);
      const said: string[] = [];
      const after = await new Storage(next, {} as any, new Bus(), { capture: (_s: string, e: Error) => said.push(e.message) } as any).backupQuick("before a restart") as any;
      const dst = join(root, `dst-${outside}`);
      expect(restore(dst, after.path).ok).toBe(true);
      const got = { told: toldOf(after), texts: textsOf(dst), want: textsOf(dir), title: titles(join(dst, "keel.db")), said };
      // (And it stops as a daemon does.)
      next.sealLog();
      next.db.close();
      return got;
    };
    // Stopped and started with nothing in between: the backup after the start is made from the log.
    const clean = await run(false);
    expect(clean.told).toBe(true);
    expect(clean.texts).toEqual(clean.want);
    // With the outside write: compared, and the write is in it. Compared because the file is not the one the
    // daemon left, not because a page the log did not name happened to be among the few read all the same:
    // nothing is reported as missed by the log.
    const written = await run(true);
    expect(written.told).toBe(false);
    expect(written.said).toEqual([]);
    expect(written.texts).toEqual(written.want);
    expect(written.texts).toContain("OUT 7".padEnd(12));
    expect(written.title).toEqual(["changed outside"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The backups kept are the newest few and the newest of each recent day (src/admin/retain.ts), with the full
// backup a kept delta is read over: the others are removed before the backup call returns, and the newest never is.
test("older backups of the same day go, the newest stays with its full backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "keel-backup-"));
  try {
    patchSettings({ backup: { recent: 1, days: 7 } });
    const src = new Store(join(root, "src"));
    const s = src.createSession({ model: "p:m", workspace: root, title: "kept" });
    const say = (t: string) => src.append(s.id, "user", { text: t.padEnd(12) + "x".repeat(3000) });
    for (let i = 0; i < 300; i++) say(`one ${i}`);
    const storage = new Storage(src, {} as any, new Bus(), {} as any);
    const full = await storage.backup("full");
    const deltas = [];
    for (let i = 0; i < 3; i++) { say(`more ${i}`); deltas.push(await storage.backup(`delta ${i}`)); }
    expect(deltas.map((d) => d.base)).toEqual(deltas.map(() => full.name));
    expect(storage.backups().map((b) => b.reason)).toEqual(["delta 2", "full"]);
    expect(readdirSync(join(src.stateDir, "backups")).filter((d) => d.startsWith("keel-"))).toHaveLength(2);
  } finally {
    patchSettings({ backup: { recent: 5, days: 0 } });
    rmSync(root, { recursive: true, force: true });
  }
});
