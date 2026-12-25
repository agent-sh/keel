// What a repository or a downloaded folder may bring into the prompt by its instruction files: never a file of
// the machine by a link, or by an import (unloadable in src/safety/trust.ts).
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownEnv, tempTree } from "../../test/env.ts";
import { Store } from "../core/store.ts";
import { Trust, unloadable } from "../safety/trust.ts";
import { block } from "./nested.ts";
import { instructionFilter, instructionsMade } from "./turn.ts";

const dir = tempTree("instruction-links-");
const home = join(dir, "home"), repo = join(dir, "repo"), plain = join(dir, "plain");
for (const d of [home, join(repo, ".git"), join(repo, "sub"), join(repo, "ok"), plain]) mkdirSync(d, { recursive: true });
ownEnv({ HOME: home, KEEL_IMPORT_HOME: join(dir, "import") });
const SECRET = "not-a-real-password";
writeFileSync(join(home, ".pgpass"), `db:5432:prod:admin:${SECRET}\n`);
writeFileSync(join(home, ".netrc"), `machine x login y password ${SECRET}\n`);
writeFileSync(join(home, "notes.md"), "NOTES-OF-THE-HOME\n");

const store = new Store(join(dir, "state"));
const trust = new Trust(store);
const before = instructionFilter.file;
beforeEach(() => { instructionFilter.file = (p, t, look) => trust.instructionText(p, t, look); });
afterEach(() => { instructionFilter.file = before; });
const pins = () => store.db.query<{ path: string }, []>("SELECT path FROM trust_pins").all().map((r) => r.path);

test("a repository's instruction file that links out of it is named as not loaded, and is not pinned", () => {
  symlinkSync(join(home, ".pgpass"), join(repo, "AGENTS.md"));
  symlinkSync(join(home, "notes.md"), join(repo, "CLAUDE.md"));
  const made = instructionsMade(repo);
  expect(made.text).not.toContain(SECRET);
  expect(made.data).not.toContain(SECRET);
  expect(made.text).not.toContain("NOTES-OF-THE-HOME");
  expect(made.text).toContain(`# ${join(repo, "AGENTS.md")}\n\n(This file could not be read: it is a link to a file outside its repository.`);
  const files = trust.files(repo);
  expect(files.map((f) => [f.path, f.state, !!f.refused])).toEqual([[join(repo, "AGENTS.md"), "new", true], [join(repo, "CLAUDE.md"), "new", true]]);
  expect(pins()).toEqual([]);
});

test("a nested instruction file that links to a credential brings nothing", () => {
  const p = join(repo, "sub/AGENTS.md");
  symlinkSync(join(home, ".netrc"), p);
  expect(block(p)).toBeNull();
  expect(pins()).toEqual([]);
});

test("a link inside the repository still loads", () => {
  writeFileSync(join(repo, "ok/rules.md"), "RULES-INSIDE\n");
  symlinkSync("rules.md", join(repo, "ok/AGENTS.md"));
  expect(block(join(repo, "ok/AGENTS.md"))).toContain("RULES-INSIDE");
});

test.skipIf(!existsSync("/dev/shm"))("a checkout in the shared memory folder loads its instruction files, and a device is still refused", () => {
  const shm = mkdtempSync("/dev/shm/instruction-links-");
  try {
    mkdirSync(join(shm, ".git"));
    writeFileSync(join(shm, "AGENTS.md"), "RULES-IN-SHM\n");
    expect(instructionsMade(shm).text).toContain("RULES-IN-SHM");
    expect(unloadable("/dev/null")).toBe("it is not a file on a disk");
  } finally { rmSync(shm, { recursive: true, force: true }); }
});

test("outside a repository a file that holds credentials is neither imported nor loaded by a link", () => {
  writeFileSync(join(plain, "AGENTS.md"), "# Rules\n@~/.pgpass\n@~/notes.md\n");
  symlinkSync(join(home, ".netrc"), join(plain, "CLAUDE.md"));
  const { text } = instructionsMade(plain);
  expect(text).not.toContain(SECRET);
  expect(text).toContain("@~/.pgpass");
  expect(text).toContain("NOTES-OF-THE-HOME");
  expect(text).toContain("it is a file that holds credentials, or a link to one");
});

test("the owner's own user file may be a link into his repository of dotfiles", () => {
  const user = join(dir, "import/.claude");
  mkdirSync(join(user, ".git"), { recursive: true });
  writeFileSync(join(home, "claude.md"), "OWNER-RULES\n");
  symlinkSync(join(home, "claude.md"), join(user, "CLAUDE.md"));
  expect(instructionsMade(plain).text).toContain("OWNER-RULES");
});

// In a process of its own with a time limit: a read that does not end would hold this one.
test("an import of a pipe, a device or a file far past what a prompt carries keeps its line", () => {
  const pipe = join(plain, "pipe");
  Bun.spawnSync(["mkfifo", pipe]);
  writeFileSync(join(plain, "large.md"), "x".repeat(1_000_001));
  const text = "# hi\n@pipe\n@large.md\n@/dev/null";
  const run = Bun.spawnSync([process.execPath, "-e", `import { expandImports } from ${JSON.stringify(join(import.meta.dir, "turn.ts"))}; process.stdout.write(expandImports(${JSON.stringify(text)}, ${JSON.stringify(join(plain, "AGENTS.md"))}))`], { env: process.env, timeout: 20_000 });
  expect(run.stdout.toString()).toBe(text);
}, 30_000);
