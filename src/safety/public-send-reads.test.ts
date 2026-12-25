import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { patchSettings, settings } from "../admin/settings.ts";
import { git } from "../core/git.ts";
import { bounded, held, heldWhy, type Deps, type Visibility } from "./public-send.ts";
import { sentencesOf } from "./private-words.ts";

// What a public send reads and what it leaves out (public-send.ts): commits made on the same line, what is the
// owner's own, short names inside longer ones, reads that fail, long texts, every text a send carries.
const tmp = () => process.env.TMPDIR ?? tmpdir();
const OWNER = "Please make the release notes shorter and move the install steps to the top.";
const owned = settings().accounts?.namespaces ?? [];
beforeAll(() => { const r = patchSettings({ accounts: { namespaces: ["github.com/acme"] } }); if (!r.ok) throw new Error(r.error); });
afterAll(() => { patchSettings({ accounts: { namespaces: owned } }); });

const sh = async (dir: string, ...args: string[]) => { const r = await git(dir, args, { mode: "plain" }); if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`); };
async function repo(message = "Fix", file = "a.txt", body = "plain\n", remote = "git@github.com:acme/open.git", author = "o <o@example.org>") {
  const dir = mkdtempSync(join(tmp(), "pub-reads-"));
  await sh(dir, "init", "-q", "-b", "main");
  await sh(dir, "config", "user.email", "o@example.org");
  await sh(dir, "config", "user.name", "o");
  await sh(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, file), body);
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", message, `--author=${author}`);
  await sh(dir, "remote", "add", "origin", remote);
  return dir;
}
type Part = { terms?: string[]; projects?: string[]; folders?: [string, string[]][]; mine?: string[]; common?: (w: string) => boolean };
const deps = (p: Part = {}, vis: Visibility = "public"): Deps => ({
  visibility: async () => vis,
  words: async () => ({ words: { terms: p.terms ?? ["buildbox"], projects: p.projects ?? [], homes: ["/home/someone"], sentences: sentencesOf([OWNER]), common: p.common }, folders: new Map(p.folders ?? []), mine: p.mine }),
});
const kinds = async (cmd: string, dir: string, p?: Part) => (await held(cmd, dir, deps(p), "s"))?.found.map((f) => `${f.kind}:${f.word}:${f.where}`) ?? null;

test("a commit made on the same line is read: what it adds, what it says, in every form", async () => {
  const dir = await repo();
  writeFileSync(join(dir, "a.txt"), "plain\nrun on buildbox now\n");
  const staged = await held("git add -A && git commit -m x && git push", dir, deps(), "s");
  expect(staged?.found[0]).toMatchObject({ kind: "host", where: "working tree:a.txt", line: 2 });
  writeFileSync(join(dir, "new.txt"), "one\ntwo buildbox\n");
  writeFileSync(join(dir, "a.txt"), "plain\n");
  const untracked = await held("git add -A && git commit -m x && git push", dir, deps(), "s");
  expect(untracked?.found[0]).toMatchObject({ kind: "host", where: "working tree:new.txt", line: 2 });
  // The same words through the shell, and with no add: what a commit -a takes.
  expect((await held("sh -c 'git add . && git commit -m x && git push'", dir, deps(), "s"))?.found[0]?.where).toBe("working tree:new.txt");
  rmNew(dir);
  expect(await held("git add -A && git commit -m x && git push", dir, deps(), "s")).toBeNull();
  for (const c of ['git commit -am "ran on buildbox"', 'git commit -qm "ran on buildbox"', 'git commit -m"ran on buildbox"', 'git commit --message="ran on buildbox"', 'git commit -S -m "ran on buildbox"', 'git commit -u -m "ran on buildbox"', 'git commit -Skey -m "ran on buildbox"', 'git tag -u key -m "ran on buildbox" v2']) {
    expect([c, (await held(`${c} && git push`, dir, deps(), "s"))?.found[0]?.kind]).toEqual([c, "host"]);
  }
  writeFileSync(join(dir, "msg.txt"), "ran on buildbox\n");
  expect((await held("git commit -F msg.txt && git push", dir, deps(), "s"))?.found[0]).toMatchObject({ kind: "host", where: "msg.txt" });
  expect((await held("git commit -F - <<'EOF'\nIt isn't done: ran on buildbox\nEOF\ngit push", dir, deps(), "s"))?.found[0]).toMatchObject({ kind: "host", where: "git commit message" });
  expect((await held("git commit -F nope.txt && git push", dir, deps(), "s"))?.unread[0]).toContain("nope.txt");
  expect((await held("git tag -a v1 -m 'from buildbox' && git push --tags", dir, deps(), "s"))?.found[0]?.where).toBe("git tag message");
  expect((await held('git commit --author="buildbox admin <a@b.example>" -m x && git push', dir, deps(), "s"))?.found[0]?.where).toBe("git commit author");
});
function rmNew(dir: string) { Bun.spawnSync(["rm", "-f", join(dir, "new.txt")]); Bun.spawnSync(["git", "checkout", "--", "a.txt"], { cwd: dir }); }

test("what a push names is read: author and committer, file paths, branch names, an annotated tag", async () => {
  const a = await repo("Fix", "a.txt", "plain\n", undefined, "buildbox admin <admin@example.org>");
  expect((await held("git push origin main", a, deps(), "s"))?.found[0]).toMatchObject({ kind: "host" });
  expect((await held("git push origin main", a, deps(), "s"))!.found[0]!.where).toMatch(/author and committer$/);
  const f = await repo("Fix", "buildbox-notes.md");
  expect((await held("git push origin main", f, deps(), "s"))?.found[0]?.where).toMatch(/file names$/);
  const b = await repo();
  await sh(b, "checkout", "-q", "-b", "feat/buildbox-fix");
  expect((await held("git push -u origin feat/buildbox-fix", b, deps(), "s"))?.found[0]?.where).toBe("git push branch names");
  expect((await held("git push -u origin HEAD", b, deps(), "s"))?.found[0]?.where).toBe("git push branch names");
  const t = await repo();
  await sh(t, "tag", "-a", "v1", "-m", "built on buildbox");
  expect((await held("git push origin v1", t, deps(), "s"))?.found.map((x) => x.where)).toContain("tag v1 message");
  expect((await held("git push --tags", t, deps(), "s"))?.found.map((x) => x.where)).toContain("tag v1 message");
});

test("the owner's own names are no private words: his login, his accounts' owners, the repository it goes to, a URL's owner", async () => {
  const dir = await repo("See https://github.com/someone/tool and github.com/acme/open and /home/someone/x for acme and someone");
  const p = { terms: ["someone", "acme", "buildbox"], mine: ["someone", "acme"] };
  expect(await kinds("git push origin main", dir, p)).toEqual(["path:/home/someone:commit " + (await head(dir)) + " message"]);
  // (Not his: a name that sits in a URL's owner place is the URL's.)
  const url = await repo("Docs at https://github.com/buildbox/tool and github.com/buildbox/x");
  expect(await held("git push origin main", url, deps(), "s")).toBeNull();
  const own = await repo("Fix the open widget", "a.txt", "plain\n", "git@github.com:acme/widget.git");
  expect(await held("git push origin main", own, deps({ terms: ["widget"], projects: ["widget"] }), "s")).toBeNull();
});
const head = async (dir: string) => (await git(dir, ["log", "-1", "--format=%h"], { mode: "plain" })).out.trim();

test("a short or common name is not found inside a longer name, but is found on its own", async () => {
  const p = { terms: ["pico", "workbox"], common: (w: string) => w === "workbox" };
  const sentence = (m: string) => repo(m);
  expect(await held("git push origin main", await sentence("Uses model-pico-large and pico_batch and pico.ts and my-workbox-2"), deps(p), "s")).toBeNull();
  for (const m of ["Ran it on pico", "Ran it on pico.", "ssh pico; done", "(pico) and pico-"]) {
    expect([m, (await held("git push origin main", await sentence(m), deps(p), "s"))?.found[0]?.word]).toEqual([m, "pico"]);
  }
  // A longer name with a mark is still found where it stands in a name.
  expect((await held("git push origin main", await sentence("deploy to buildbox-ci"), deps(), "s"))?.found[0]?.word).toBe("buildbox");
});

test("a probe is cut at its end, whatever its helpers hold open", async () => {
  const t0 = Date.now();
  const r = await bounded(["sh", "-c", "sleep 30 & sleep 30"], { PATH: process.env.PATH }, 400);
  expect(r.code).toBe(-1);
  expect(Date.now() - t0).toBeLessThan(5000);
});

test("a push to a folder of this machine goes to no public place", async () => {
  const dir = await repo("Deploy from buildbox");
  for (const c of ["git push . main:other", "git push ../elsewhere main", "git push file:///x/y main"]) expect([c, await held(c, dir, deps(), "s")]).toEqual([c, null]);
  expect(await held("cd /gone/folder && git push origin main", dir, deps(), "s")).toBeNull();
});

test("what could not be read holds the call, and says what", async () => {
  const dir = await repo();
  const h = await held("git push origin no-such-branch", dir, deps(), "s");
  expect(h?.found).toEqual([]);
  expect(h?.unread[0]).toContain("reading the commits failed");
  expect(heldWhy(h!)).toContain("could not be read for private words");
  // A folder that is no repository sends nothing: nothing is missing.
  expect(await held("git push origin main", mkdtempSync(join(tmp(), "pub-nogit-")), deps(), "s")).toBeNull();
  expect((await held("gh pr create --title T -F missing.md", dir, deps(), "s"))?.unread[0]).toContain("missing.md could not be read");
  expect((await held("cd \"$WHERE\" && git push", dir, deps(), "s"))?.unread[0]).toContain("the folder it runs in is not known");
  // A private repository has nothing to read, and nothing unread.
  expect(await held("git push origin main", dir, deps({}, "private"), "s")).toBeNull();
});

test("a long text is read in slices with the loop free between, and a unit is capped", async () => {
  const lines: string[] = [];
  for (let i = 1; i <= 120_000; i++) lines.push(i === 90_000 ? "now on buildbox" : `line number ${i} of a long file`);
  const dir = await repo("Big", "big.txt", lines.join("\n") + "\n");
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  const h = await held("git push origin main", dir, deps(), "s");
  clearInterval(timer);
  expect(h?.found[0]).toMatchObject({ kind: "host", line: 90_000 });
  expect(ticks).toBeGreaterThan(2);
  const huge = await repo("Huge", "huge.txt", "x".repeat(60) + "\n".repeat(1) + "y ".repeat(2_400_000) + "\nbuildbox\n");
  const g = await held("git push origin main", huge, deps(), "s");
  expect(g?.found).toEqual([]);
  expect(g?.unread.join("\n")).toContain("were not read");
});

test("a body file the line writes before it sends is read from what wrote it, or held as unread", async () => {
  const dir = await repo();
  const d = deps();
  expect((await held("cat > b.md <<'EOF'\nran on buildbox\nEOF\ngh pr create --title T --body-file b.md", dir, d, "s"))?.found[0]).toMatchObject({ kind: "host", where: "b.md" });
  expect((await held("echo 'ran on buildbox' > b.md && gh pr create -t T -F b.md", dir, d, "s"))?.found[0]?.kind).toBe("host");
  expect((await held("echo 'ran on buildbox' | gh pr create -t T -F -", dir, d, "s"))?.found[0]?.kind).toBe("host");
  expect(await held("printf 'a\\n' | tee b.md && gh pr create -t T -F b.md", dir, d, "s")).toBeNull();
  const other = await held("make-notes > b.md && gh pr create -t T -F b.md", dir, d, "s");
  expect(other?.found).toEqual([]);
  expect(other?.unread[0]).toContain("an earlier command of the line writes it");
  const piped = await held("make-notes | gh pr create -t T -F -", dir, d, "s");
  expect(piped?.unread[0]).toContain("standard input");
  // A document with prose in it (an apostrophe) is still the text that is sent.
  expect((await held("cat > b.md <<'EOF'\nIt isn't done: ran on buildbox\nEOF\ngh pr create -t T -F b.md", dir, d, "s"))?.found[0]).toMatchObject({ kind: "host", line: 1 });
  expect((await held("gh pr comment 3 -F - <<'EOF'\nIt isn't done: ran on buildbox\nEOF", dir, d, "s"))?.found[0]?.kind).toBe("host");
  // A file the line does not write is read where it is.
  writeFileSync(join(dir, "c.md"), "buildbox\n");
  expect((await held("gh pr create -t T -F c.md", dir, d, "s"))?.found[0]?.kind).toBe("host");
});

test("what gh publishes besides pr and issue is read: release, merge, api, public gist, repo edit", async () => {
  const dir = await repo();
  writeFileSync(join(dir, "notes.md"), "built on buildbox\n");
  const cases: [string, string][] = [
    ["gh release create v1.0 -t Rel -n 'built on buildbox'", "gh release create body"],
    ["gh release create v1.0 -F notes.md", "notes.md"],
    ["gh release edit v1.0 --notes 'built on buildbox'", "gh release edit body"],
    ["gh pr merge 4 --squash -b 'built on buildbox'", "gh pr merge body"],
    ["gh pr merge 4 -t 'buildbox fix' --delete-branch", "gh pr merge title"],
    ["gh api repos/acme/open/issues -f title=T -f body='built on buildbox'", "gh api body"],
    ["gh api repos/acme/open/issues/3/comments -F body=@notes.md", "notes.md"],
    ["gh api -X PATCH repos/acme/open --raw-field description='buildbox tool'", "gh api description"],
    ["gh gist create --public notes.md", "notes.md"],
    ["gh gist create -p -d 'buildbox notes' notes.md", "gh gist create title"],
    ["gh repo edit acme/open -d 'a tool for buildbox'", "gh repo edit title"],
    ["gh repo edit --homepage https://buildbox.example/x", "gh repo edit title"],
    ["gh issue close 3 --comment 'on buildbox'", "gh issue close body"],
    ["gh issue close 3 -r completed -c 'on buildbox'", "gh issue close body"],
    ["gh issue reopen 3 -c 'on buildbox'", "gh issue reopen body"],
    ["gh pr close 3 -dc 'on buildbox'", "gh pr close body"],
    ["gh pr reopen 3 -c 'on buildbox'", "gh pr reopen body"],
    ["gh pr new -t T -b 'on buildbox'", "gh pr create body"],
    ["gh issue new -t T -b 'on buildbox'", "gh issue create body"],
    ["gh release new v1.0 -n 'on buildbox'", "gh release create body"],
    ["gh gist new -p notes.md", "notes.md"],
    ["gh pr create -t T -b'on buildbox'", "gh pr create body"],
    ["gh pr create -t T -b='on buildbox'", "gh pr create body"],
    ["gh pr create -b x -dt 'on buildbox'", "gh pr create title"],
    ["gh pr review 3 -a -b 'on buildbox'", "gh pr review body"],
    ["gh pr merge 3 -m -b 'on buildbox'", "gh pr merge body"],
    ["gh api repos/acme/open/issues/3/comments -fbody='on buildbox'", "gh api body"],
    ["gh repo create acme/new --public -d 'a tool for buildbox'", "gh repo create title"],
  ];
  for (const [c, where] of cases) expect([c, (await held(c, dir, deps(), "s"))?.found[0]?.where]).toEqual([c, where]);
  // Not a publication: a secret gist, a read, a clean text.
  expect(await held("gh gist create notes.md", dir, deps(), "s")).toBeNull();
  expect(await held("gh repo create acme/new --private -d 'a tool for buildbox'", dir, deps(), "s")).toBeNull();
  expect(await held("gh api repos/acme/open/issues -X GET -f state=open", dir, deps(), "s")).toBeNull();
  expect(await held("gh release create v1.0 -n 'fixes'", dir, deps(), "s")).toBeNull();
  // The repository decides: a private one is not read.
  expect(await held("gh release create v1.0 -R acme/closed -n 'built on buildbox'", dir, { ...deps(), visibility: async (r) => (r.path[1] === "closed" ? "private" : "public") }, "s")).toBeNull();
});

test("a project's name is private only for a live folder whose repository is not public", async () => {
  const live = mkdtempSync(join(tmp(), "pub-proj-"));
  mkdirSync(join(live, "side-app"));
  const folder = join(live, "side-app");
  await sh(folder, "init", "-q");
  const msg = "Work on side-app today";
  const dir = await repo(msg);
  const p = (f: string[]) => ({ projects: ["side-app"], terms: [], folders: [["side-app", f]] as [string, string[]][] });
  expect((await held("git push origin main", dir, deps(p([folder])), "s"))?.found[0]).toMatchObject({ kind: "project", word: "side-app" });
  // The folder is gone: not his project any more.
  expect(await held("git push origin main", dir, deps(p([join(live, "gone")])), "s")).toBeNull();
  // Its repository is public: nothing private in the name.
  await sh(folder, "remote", "add", "origin", "https://github.com/acme/side-app.git");
  expect(await held("git push origin main", dir, deps(p([folder])), "s")).toBeNull();
  // Never the name of the repository the text goes to.
  const same = await repo(msg, "a.txt", "plain\n", "git@github.com:acme/side-app.git");
  await sh(folder, "remote", "remove", "origin");
  expect(await held("git push origin main", same, deps(p([folder])), "s")).toBeNull();
});

test("a push that names an address counts only what that repository has, not what another remote has", async () => {
  const dir = await repo("ran on buildbox", "a.txt", "plain\n", "git@github.com:acme/closed.git");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const d = { ...deps(), visibility: async (r: { path: string[] }): Promise<Visibility> => (r.path[1] === "closed" ? "private" : "public") };
  expect((await held("git push https://github.com/acme/open.git main", dir, d, "s"))?.found[0]?.where).toMatch(/^commit \w+ message$/);
  // The same repository under a remote's name, by another address: what it has says nothing new.
  await sh(dir, "remote", "add", "pub", "git@github.com:acme/open.git");
  await sh(dir, "update-ref", "refs/remotes/pub/main", "main");
  expect(await held("git push https://github.com/acme/open.git main", dir, d, "s")).toBeNull();
});

test("a commit made on the same line is read with what its add takes: an ignored file by -f, the whole tree by -A from a subfolder", async () => {
  const dir = await repo("Fix", ".gitignore", "p.env\nout/\n");
  mkdirSync(join(dir, "sub"));
  mkdirSync(join(dir, "out"));
  const line = async (add: string, at = dir) => (await held(`${add} && git commit -m x && git push`, at, deps(), "s"))?.found[0]?.where ?? null;
  writeFileSync(join(dir, "p.env"), "HOST=buildbox\n");
  writeFileSync(join(dir, "out/log.txt"), "on buildbox\n");
  for (const a of ["git add -f p.env", "git add --force -- p.env", "git add -vf p.env"]) expect([a, await line(a)]).toEqual([a, "working tree:p.env"]);
  expect(await line("git add -f out")).toBe("working tree:out/log.txt");
  expect(await line("git add -Af", join(dir, "sub"))).toMatch(/^working tree:\.\.\//);
  // Ignored, and not asked for: not in the commit.
  expect(await line("git add -A")).toBeNull();
  writeFileSync(join(dir, "top.txt"), "on buildbox\n");
  for (const a of ["git add -A", "git add --all", "git add :/", "git add .."]) expect([a, await line(a, join(dir, "sub"))]).toEqual([a, "working tree:../top.txt"]);
  expect(await line("git add .", join(dir, "sub"))).toBeNull();
});

test("a message or a body a substitution or a variable makes is read from what it is made of, or held as unread", async () => {
  const dir = await repo();
  writeFileSync(join(dir, "notes.md"), "ran on buildbox\n");
  writeFileSync(join(dir, "clean.md"), "all good\n");
  const doc = (body: string, open = "'EOT'") => `"$(cat <<${open}\n${body}\nEOT\n)"`;
  const why = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  for (const [open, send] of [["git commit --allow-empty -m ", " && git push origin main"], ["gh pr create -t T --body ", ""]] as const) {
    for (const v of [doc("Fix on buildbox"), doc("It isn't done: buildbox"), doc("Fix on buildbox", "EOT"), '"$(cat notes.md)"', '"`cat notes.md`"', '"Fix: $(cat < notes.md)"', "\"$(printf 'on %s' buildbox)\""]) {
      expect([v, await why(open + v + send)]).toEqual([v, "buildbox"]);
    }
    for (const set of ["M=$(cat notes.md)", "M='ran on buildbox'", "N=buildbox; M=\"on $N\""]) expect([set, await why(`${set}; ${open}"$M"${send}`)]).toEqual([set, "buildbox"]);
    expect(await why(`${open}"$(make-notes)"${send}`)).toContain("`make-notes` makes a part of it, which could not be read");
    expect(await why(`${open}"$NOTES"${send}`)).toContain("$NOTES makes a part of it");
    expect(await why(`${open}"$(cat nope.md)"${send}`)).toContain("nope.md could not be read");
    for (const v of [doc("Fix it, isn't it"), '"$(cat clean.md)"', "'costs $5 `x`'", '"wip $(date +%F)"', "$'a\\nb'"]) expect([v, await why(open + v + send)]).toEqual([v, null]);
  }
  expect(await why('B=$(cat notes.md); gh api repos/acme/open/issues -f title=T -f body="$B"')).toBe("buildbox");
});

test("what the line merges, checks out, rebases or picks before the push is read with it", async () => {
  const dir = await repo();
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  await sh(dir, "checkout", "-q", "-b", "topic");
  writeFileSync(join(dir, "b.txt"), "on buildbox\n");
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "More");
  await sh(dir, "commit", "-q", "--allow-empty", "-m", "Clean on top");
  await sh(dir, "checkout", "-q", "main");
  const world: Deps = { ...deps(), visibility: async (r) => (r.path[0] === "other" ? "private" : "public") };
  const why = async (c: string) => { const h = await held(c, dir, world, "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  for (const c of ["git merge topic && git push origin main", "git merge --no-ff -m x topic 2>&1 | tail -3; git push", "git checkout topic && git push -u origin HEAD", "git switch topic && git push", "git checkout -b other topic && git push -u origin HEAD",
    "git rebase topic && git push origin main", "git rebase --onto topic main && git push origin main", "git reset --hard topic && git push -f origin main", "git cherry-pick topic~1 && git push origin main", "git cherry-pick main..topic && git push origin main",
    "git checkout topic -- b.txt && git commit -m x && git push", "git branch -f main topic && git push origin main", "git pull . topic && git push origin main", "sh -c 'git merge topic' && git push origin main", "git merge topic && sh -c 'git push origin main'",
    "B=topic; git merge $B && git push origin main", "git merge $(make-name) && git push origin main", `git -C ${dir} merge topic && git push origin main`]) expect([c, await why(c)]).toEqual([c, "buildbox"]);
  expect((await held("git merge --no-ff -m 'from buildbox' main && git push origin main", dir, deps(), "s"))?.found[0]?.where).toBe("git merge message");
  expect((await held("git checkout -b buildbox-fix && git push -u origin HEAD", dir, deps(), "s"))?.found[0]?.where).toBe("git push branch names");
  expect((await held("git merge topic~1 && git push origin main", dir, deps({ terms: ["nothing"] }), "s"))).toBeNull();
  // Only the commit that is picked is sent, a move after the push is none of its, and a word may name a file.
  for (const c of ["git cherry-pick topic && git push origin main", "git push origin main && git checkout topic", "git checkout a.txt && git push origin main", "git reset a.txt && git push origin main", "git merge origin/main && git push origin main", "git branch -d topic; git push origin main"]) expect([c, await why(c)]).toEqual([c, null]);
  // What is not on the disk: a pull from where the push goes brings nothing new there; from elsewhere it is not read.
  await sh(dir, "remote", "add", "fork", "git@github.com:other/open.git");
  for (const c of ["git pull && git push", "git pull --rebase origin main && git push origin main", "git fetch origin && git rebase origin/main && git push", "git fetch fork && git push origin main"]) expect([c, await why(c)]).toEqual([c, null]);
  for (const c of ["git pull fork main && git push origin main", "git fetch fork && git merge fork/main && git push origin main", "git fetch fork x && git merge FETCH_HEAD && git push origin main", "git merge no-such && git push origin main"]) expect([c, await why(c)]).toEqual([c, expect.stringContaining("the commits it brings could not be read")]);
  // What comes from a repository that is public itself says nothing new, unless the line leads the remote elsewhere.
  await sh(dir, "remote", "add", "upstream", "git@github.com:big/open.git");
  await sh(dir, "update-ref", "refs/remotes/upstream/main", "topic");
  for (const c of ["git fetch upstream && git rebase upstream/main && git push origin main", "git fetch upstream && git merge upstream/main && git push origin main", "git pull upstream main && git push origin main", "git pull https://github.com/big/open.git main && git push origin main", "git fetch upstream main && git merge FETCH_HEAD && git push origin main"]) expect([c, await why(c)]).toEqual([c, null]);
  for (const c of ["git fetch --all && git merge upstream/main && git push origin main", "git remote set-url upstream git@github.com:other/open.git && git pull upstream main && git push origin main", "git fetch fork && git fetch upstream && git merge FETCH_HEAD && git push origin main"]) expect([c, await why(c)]).toEqual([c, expect.stringContaining("the commits it brings could not be read")]);
  expect(await why("git fetch upstream && git merge topic && git push origin main")).toBe("buildbox");
  // A patch is read for what it adds and says.
  writeFileSync(join(dir, "p.patch"), "From: o\nSubject: Fix\n\ndiff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-on buildbox\n+plain\n");
  expect(await why("git am p.patch && git push origin main")).toBeNull();
  writeFileSync(join(dir, "q.patch"), "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-plain\n+on buildbox\n");
  expect(await why("git apply q.patch && git commit -am x && git push origin main")).toBe("buildbox");
  expect(await why("git am gone.patch && git push origin main")).toContain("gone.patch could not be read");
});

test("a public repository made from a folder with --push is read whole, whatever another remote has", async () => {
  const dir = await repo("ran on buildbox");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  // (The new repository is not there to be asked: what is said of it counts for nothing.)
  const d = deps({}, "private");
  for (const c of ["gh repo create acme/new --public --source . --push", "gh repo create acme/new --public --push -s=.", `cd / && gh repo new new --push --public --source ${dir}`]) expect([c, (await held(c, dir, d, "s"))?.found[0]?.where]).toEqual([c, expect.stringMatching(/^commit \w+ message$/)]);
  const clean = await repo();
  writeFileSync(join(clean, "b.txt"), "on buildbox\n");
  expect((await held("git add -A && git commit -m x && gh repo create acme/new --public --source . --push", clean, d, "s"))?.found[0]?.where).toBe("working tree:b.txt");
  for (const c of ["gh repo create acme/new --private --source . --push", "gh repo create acme/new --public --source ."]) expect([c, await held(c, dir, d, "s")]).toEqual([c, null]);
});

const openOnly = (p: Part = {}): Deps => ({ ...deps(p), visibility: async (r) => (r.path[1] === "open" ? "public" : "private") });
test("a push to a remote with several push addresses is read when any of them is public", async () => {
  const dir = await repo("ran on buildbox", "a.txt", "plain\n", "git@github.com:acme/closed.git");
  await sh(dir, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/closed.git");
  await sh(dir, "remote", "set-url", "--add", "--push", "origin", "../mirror");
  for (const c of ["git push origin main", "git push"]) expect([c, await held(c, dir, openOnly(), "s")]).toEqual([c, null]);
  await sh(dir, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/open.git");
  for (const c of ["git push origin main", "git push"]) expect(await held(c, dir, openOnly(), "s")).toMatchObject({ acts: ["git push to github.com/acme/open"], to: ["github.com/acme/open"], found: [{ word: "buildbox" }] });
});

test("a push address of another repository than the fetch address counts what that repository has, not what the fetched one has", async () => {
  const dir = await repo("ran on buildbox", "a.txt", "plain\n", "git@github.com:acme/closed.git");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  await sh(dir, "config", "remote.origin.pushurl", "git@github.com:acme/open.git");
  const where = async (c: string, d = openOnly()) => (await held(c, dir, d, "s"))?.found[0]?.where ?? null;
  for (const c of ["git push origin main", "git push", "git remote set-url --push origin https://github.com/acme/open.git && git push origin main"]) expect([c, await where(c)]).toEqual([c, expect.stringMatching(/^commit \w+ message$/)]);
  // The same repository by another address, one that is public to fetch from, or one another remote tracks.
  await sh(dir, "config", "remote.origin.url", "https://github.com/acme/open.git");
  expect(await where("git push origin main")).toBeNull();
  await sh(dir, "config", "remote.origin.url", "https://github.com/up/tool.git");
  expect(await where("git push origin main", deps())).toBeNull();
  expect(await where("git push origin main")).not.toBeNull();
  await sh(dir, "remote", "add", "pub", "https://github.com/acme/open.git");
  await sh(dir, "update-ref", "refs/remotes/pub/main", "main");
  expect(await where("git push origin main")).toBeNull();
});

test("the name of a file with no lines to show is read: a binary one, an empty one, a change of mode", async () => {
  const p = { projects: ["buildbox"], terms: [], folders: [["buildbox", [mkdtempSync(join(tmp(), "pub-box-"))]]] as [string, string[]][] };
  for (const [name, body] of [["buildbox.png", "\x89PNG\0\x01"], ["buildbox.txt", ""], ["on buildbox", ""]] as const) {
    const dir = await repo("Fix", name, body);
    expect([name, await held("git push origin main", dir, deps(), "s")]).toEqual([name, expect.objectContaining({ found: [expect.objectContaining({ word: "buildbox", where: expect.stringMatching(/file names$/), text: name })] })]);
    // (A project's name in a file the repository has already says nothing new.)
    await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
    await sh(dir, "update-index", "--chmod=+x", name);
    await sh(dir, "commit", "-q", "-m", "Mode");
    expect((await held("git push origin main", dir, deps(), "s"))?.found[0]?.text).toBe(name);
    expect(await held("git push origin main", dir, deps(p), "s")).toBeNull();
    await sh(dir, "rm", "-q", "--cached", name);
    expect((await held("git commit -m x && git push", dir, deps({ terms: ["none"] }), "s"))).toBeNull();
  }
});

test("a file git shows no lines of is read when it is text: one an attribute marks, and UTF-16", async () => {
  const dir = await repo("Fix", ".gitattributes", "*.lock -diff\n*.gen binary\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const utf16 = (s: string, big = false) => { const b = Buffer.from(s, "utf16le"); return big ? b.swap16() : b; };
  const hits = async (c = "git push origin main", d = deps()) => { const h = await held(c, dir, d, "s"); return h && [h.found.map((f) => `${f.where.replace(/^commit \w+/, "commit")}:${f.line}`), h.unread]; };
  const line = "git add -A && git commit -m x && git push origin main";
  const all: [string, Buffer][] = [["x.lock", Buffer.from("one\non buildbox\n")], ["ü y.gen", Buffer.from("one\non buildbox\n")], ["le.txt", utf16("one\non buildbox\n")], ["be.txt", utf16("one\non buildbox\n", true)], ["bom.txt", utf16("\ufeffone\non buildbox\n")]];
  for (const [name, body] of all) {
    // (Not tracked yet, tracked and changed, and committed.)
    writeFileSync(join(dir, name), body);
    expect([name, await hits(line)]).toEqual([name, [[`working tree:${name}:2`], []]]);
    writeFileSync(join(dir, name), name.includes(".txt") ? utf16("one\n") : "one\n");
    await sh(dir, "add", "-A");
    await sh(dir, "commit", "-q", "-m", "Add");
    expect([name, await hits()]).toEqual([name, null]);
    writeFileSync(join(dir, name), body);
    expect([name, await hits("git commit -am x && git push origin main")]).toEqual([name, [[`working tree:${name}:2`], []]]);
    await sh(dir, "commit", "-q", "-am", "More");
    expect([name, await hits()]).toEqual([name, [[`commit:${name}:2`], []]]);
    await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  }
  // What the file said before is not new, a deleted one says nothing, and neither does a picture.
  writeFileSync(join(dir, "x.lock"), "one\non buildbox\ntwo\n");
  writeFileSync(join(dir, "p.png"), Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rbuildbox"), Buffer.alloc(3000, 7)]));
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "More");
  await sh(dir, "rm", "-q", "x.lock");
  await sh(dir, "commit", "-q", "-m", "Less");
  expect(await hits()).toBeNull();
  // A large one: said when an attribute hides it, not when it is a picture.
  writeFileSync(join(dir, "big.png"), Buffer.alloc(5_000_000));
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "Big");
  expect(await hits()).toBeNull();
  writeFileSync(join(dir, "big.lock"), "a\n".repeat(2_500_000));
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "Big");
  expect(await hits()).toEqual([[], [expect.stringContaining("big.lock is over 4 MB")]]);
});

test("what a merge commit holds that none of its parents do is read: a conflict's resolution, a file added in it", async () => {
  const dir = await repo("Fix", "a.txt", "one\ntwo\nthree\n");
  await sh(dir, "checkout", "-q", "-b", "side");
  writeFileSync(join(dir, "a.txt"), "zero\none\nside\nthree\nfrom buildbox\n");
  await sh(dir, "commit", "-q", "-am", "Side");
  await sh(dir, "checkout", "-q", "main");
  writeFileSync(join(dir, "a.txt"), "one\nmain\nthree\n");
  await sh(dir, "commit", "-q", "-am", "Main");
  const base = (await git(dir, ["rev-parse", "HEAD"], { mode: "plain" })).out.trim();
  const merged = async (text: string) => {
    await sh(dir, "reset", "-q", "--hard", base);
    await git(dir, ["merge", "side"], { mode: "plain" });
    writeFileSync(join(dir, "a.txt"), text);
    await sh(dir, "add", "-A");
    await sh(dir, "commit", "-q", "-m", "Merge");
    return (await held("git push origin main", dir, deps(), "s"))?.found.map((f) => `${f.where.replace(/^commit \w+/, "commit")}:${f.line}`) ?? null;
  };
  await sh(dir, "update-ref", "refs/remotes/origin/side", "side");
  // (What a parent holds is that commit's own, here there already.)
  expect(await merged("zero\none\nside main\nthree\nfrom buildbox\n")).toBeNull();
  expect(await merged("zero\none\nside\nmain on buildbox\nthree\nfrom buildbox\n")).toEqual(["commit:a.txt:4"]);
  writeFileSync(join(dir, "buildbox.png"), "\0");
  expect(await merged("zero\none\nside main\nthree\nfrom buildbox\n")).toEqual(["commit file names:2"]);
  // A merge that is copied brings what it changes against its first parent.
  await sh(dir, "branch", "m");
  await sh(dir, "checkout", "-q", "-b", "other", base);
  expect((await held("git cherry-pick -m 1 m && git push origin other", dir, deps(), "s"))?.found.map((f) => f.where.replace(/^commit \w+/, "commit"))).toContain("commit:a.txt");
});

test("a push that names no refspec is read for what the settings make it send, not for the current branch alone", async () => {
  const dir = await repo();
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  await sh(dir, "checkout", "-q", "-b", "side");
  await sh(dir, "commit", "-q", "--allow-empty", "-m", "on buildbox");
  await sh(dir, "checkout", "-q", "main");
  const word = async (c: string) => (await held(c, dir, deps(), "s"))?.found[0]?.word ?? null;
  const set = async (...kv: [string, string][]) => { for (const [k, v] of kv) await sh(dir, "config", "--add", k, v); };
  const unset = async (k: string) => sh(dir, "config", "--unset-all", k);
  for (const c of ["git push", "git push origin", "git push origin main"]) expect([c, await word(c)]).toEqual([c, null]);
  for (const c of ["git push origin :", "git push origin 'refs/heads/*'", "git -c push.default=matching push", "git -c remote.origin.push=side push origin"]) expect([c, await word(c)]).toEqual([c, "buildbox"]);
  for (const [k, v] of [["push.default", "matching"], ["remote.origin.push", "refs/heads/*:refs/heads/*"], ["remote.origin.push", "+refs/heads/side:refs/heads/x"], ["remote.origin.mirror", "true"]] as const) {
    await set([k, v]);
    for (const c of ["git push", "git push origin"]) expect([k, v, c, await word(c)]).toEqual([k, v, c, "buildbox"]);
    // (A push that says what it sends goes by its words, and one to another place by none of the remote's.)
    if (k !== "remote.origin.mirror") expect([k, v, await word("git push origin main")]).toEqual([k, v, null]);
    await unset(k);
  }
  await set(["remote.origin.push", "refs/heads/main"], ["remote.other.push", "refs/heads/side"], ["push.default", "matching"]);
  expect(await word("git push")).toBeNull();
});

test("a push of many refs is read for their names and for what its tags say", async () => {
  const where = async (c: string, dir: string) => (await held(c, dir, deps(), "s"))?.found.map((f) => `${f.where}:${f.text}`) ?? null;
  const b = await repo();
  await sh(b, "branch", "buildbox-b");
  const name = ["git push branch names:buildbox-b"];
  for (const c of ["git push --all origin", "git push --branches", "git push --mirror", "git push origin 'refs/heads/*:refs/heads/*'", "git push origin 'refs/heads/build*:refs/heads/build*'"]) expect([c, await where(c, b)]).toEqual([c, name]);
  for (const c of ["git push --tags", "git push origin main", "git push --follow-tags origin main", "git push origin 'refs/heads/m*:refs/heads/m*'"]) expect([c, await where(c, b)]).toEqual([c, null]);
  // (A branch the other side has says nothing new.)
  await sh(b, "update-ref", "refs/remotes/origin/buildbox-b", "main");
  expect(await where("git push --all origin", b)).toBeNull();
  const t = await repo();
  await sh(t, "tag", "buildbox-1");
  for (const c of ["git push --tags", "git push --mirror", "git push origin 'refs/tags/*'"]) expect([c, await where(c, t)]).toEqual([c, ["git push branch names:buildbox-1"]]);
  // (Only an annotated tag goes with --follow-tags.)
  for (const c of ["git push --follow-tags origin main", "git push --all"]) expect([c, await where(c, t)]).toEqual([c, null]);
  const a = await repo();
  await sh(a, "tag", "-a", "v1", "-m", "from buildbox");
  const said = ["tag v1 message:from buildbox"];
  for (const c of ["git push --mirror", "git push --tags", "git push --follow-tags origin main", "git push --follow-tags", "git push --follow-tags --all", "git push origin 'refs/tags/*:refs/tags/*'", "git -c push.followTags=true push"]) expect([c, await where(c, a)]).toEqual([c, said]);
  await sh(a, "config", "push.followTags", "true");
  expect(await where("git push origin main", a)).toEqual(said);
  expect(await where("git push --no-follow-tags origin main", a)).toBeNull();
  // (Not one on what is not sent.)
  await sh(a, "checkout", "-q", "--orphan", "other");
  await sh(a, "commit", "-q", "-m", "Other");
  expect(await where("git push origin other", a)).toBeNull();
  // One the same line makes.
  const n = await repo();
  for (const c of ["git tag buildbox-1 && git push --tags", "git branch buildbox-1 && git push --all"]) expect([c, await where(c, n)]).toEqual([c, ["git push branch names:buildbox-1"]]);
  // Each of many tags is read.
  const m = await repo();
  for (let i = 0; i < 210; i++) await sh(m, "tag", `v${1000 + i}`);
  await sh(m, "tag", "-a", "v9", "-m", "from buildbox");
  expect(await where("git push --tags", m)).toEqual(["tag v9 message:from buildbox"]);
});

test("a file the line writes and then commits is read from what writes it, or said to be unread", async () => {
  const dir = await repo("Fix", ".gitignore", "*.log\n");
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "t.txt"), "plain\n");
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "More");
  const why = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found[0]?.where ?? h.unread[0] ?? ""); };
  const push = "git commit -m x && git push";
  for (const [c, where] of [
    [`echo "on buildbox" > n.txt && git add n.txt && ${push}`, "working tree:n.txt"],
    [`cat > sub/n.txt <<'EOF'\nIt isn't done: buildbox\nEOF\ngit add sub && ${push}`, "working tree:sub/n.txt"],
    [`cd sub && echo "on buildbox" > ../n.txt && git add -A && ${push}`, "working tree:../n.txt"],
    [`echo "on buildbox" | tee n.txt; git add '*.txt'; ${push}`, "working tree:n.txt"],
    [`echo "on buildbox" > n.log && git add -f n.log && ${push}`, "working tree:n.log"],
    [`echo "on buildbox" >> t.txt && git commit -am x && git push`, "working tree:t.txt"],
    [`echo "on buildbox" >> t.txt && git commit -m x t.txt && git push`, "working tree:t.txt"],
    [`echo "on buildbox" >> t.txt && git add -u && ${push}`, "working tree:t.txt"],
    [`sh -c 'echo "on buildbox" > n.txt && git add . && ${push}'`, "working tree:n.txt"],
    [`echo hi > buildbox.txt && git add . && ${push}`, "working tree new file names"],
    [`make-notes > n.txt && git add . && ${push}`, "the commit made on this line: n.txt is written by an earlier command of the line, and its text could not be read"],
  ] as const) expect([c, await why(c)]).toEqual([c, where]);
  // Not in the commit: another path, one git ignores, one it does not follow, one outside, one written after.
  for (const c of [
    `make-notes > n.txt && git add sub && ${push}`,
    `run-tests > out.log && git add -A && ${push}`,
    `make-notes > n.txt && git commit -am x && git push`,
    `make-notes > t.txt && git add sub && git commit -m "$(cat <<'EOF'\nFix [x]\nEOF\n)" && git push`,
    `make-notes > ../n.txt && git add -A && ${push}`,
    `git add -A && ${push} > n.txt`,
    `git add -A && ${push} 2>&1 | tee n.txt`,
    `echo fine > n.txt && git add -A && ${push}`,
  ]) expect([c, await why(c)]).toEqual([c, null]);
});

test("a clean line added to a file is not held for the lines the file has already", async () => {
  const dir = await repo("Fix", "n.md", "old line about buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git commit -m x && git push";
  for (const c of [`echo more >> n.md && git add n.md && ${push}`, "echo more >> n.md && git commit -am x && git push origin main", `cat >> n.md <<'EOF'\nmore\nEOF\ngit add n.md && ${push}`, `echo more | tee -a n.md; git add n.md && ${push}`,
    `echo more >> n.md; echo again >> n.md; git add n.md && ${push}`, `git checkout -b feat && echo more >> n.md && git add n.md && git commit -m x && git push -u origin HEAD`]) expect([c, await at(c)]).toEqual([c, null]);
  // What it adds is read, at its line, and so is what stood in the file but not in HEAD.
  expect(await at(`echo "on buildbox" >> n.md && git add n.md && ${push}`)).toBe("working tree:n.md:2");
  // (After the line moves HEAD, a line it writes is new there though the HEAD of now has it.)
  expect(await at(`git checkout -b feat && echo "old line about buildbox" >> n.md && git add n.md && git commit -m x && git push -u origin HEAD`)).toBe("working tree:n.md:2");
  expect(await at(`git checkout -b feat && sh -c 'echo "old line about buildbox" >> n.md && git commit -am x' && git push -u origin HEAD`)).toBe("working tree:n.md:2");
  writeFileSync(join(dir, "n.md"), "old line about buildbox\nnew on buildbox\n");
  expect(await at(`echo more >> n.md && git add n.md && ${push}`)).toBe("working tree:n.md:2");
});

test("a GraphQL query through gh is a read, and a value a loop gives is known", async () => {
  const dir = await repo();
  const why = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  writeFileSync(join(dir, "q.graphql"), "query($n:Int!){x(n:$n){id}}\n");
  writeFileSync(join(dir, "m.graphql"), "mutation($b:String!){add(body:$b){id}}\n");
  for (const c of [
    `gh api graphql -F owner=acme -F name=open -F pr="$PR" -f query='query($owner:String!,$name:String!,$pr:Int!){repository(owner:$owner,name:$name){id}}'`,
    "gh api graphql -f query='query($n:Int!){x(n:$n){id}}' -F n=$PR",
    "PR=$(gh pr view --json number -q .number); gh api graphql -f query='query($n:Int!){x(n:$n){id}}' -F n=$PR",
    "Q='query($n:Int!){x(n:$n){id}}'; gh api graphql -f query=\"$Q\" -F n=$PR",
    "gh api graphql -F query=@q.graphql -F n=$PR",
    "for n in 1 2; do gh api graphql -F pr=$n -f query='query($pr:Int!){x}'; done",
    "for n in 1 2; do gh api repos/acme/open/issues/3/comments -f body=$n; done",
  ]) expect([c, await why(c)]).toEqual([c, null]);
  const lost = expect.stringContaining("could not be read");
  for (const [c, what] of [
    ["gh api graphql -f query='mutation($b:String!){add(body:$b){id}}' -f b='on buildbox'", "buildbox"],
    ["gh api graphql -f query='mutation($b:String!){add(body:$b){id}}' -f b=\"$B\"", lost],
    ["gh api graphql -F query=@m.graphql -f b='on buildbox'", "buildbox"],
    ["gh api graphql -f query=\"$Q\" -f b=x", lost],
    ["gh api graphql -f query='{x}' -f \"$K=$V\"", lost],
    ["for b in buildbox other; do gh api repos/acme/open/issues -f title=$b; done", "buildbox"],
    ["for b in $(make-names); do gh api repos/acme/open/issues -f title=$b; done", lost],
  ] as const) expect([c, await why(c)]).toEqual([c, what]);
});

test("a changed file whose name git shows quoted is read under its own name", async () => {
  const dir = await repo("Fix", ".gitattributes", "*.lock -diff\n"), name = 'q"b\\ c\td.lock';
  writeFileSync(join(dir, name), "plain\n");
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "-m", "More");
  const push = "git commit -am x && git push";
  writeFileSync(join(dir, name), "clean\n");
  expect(await held(push, dir, deps(), "s")).toBeNull();
  writeFileSync(join(dir, name), "on buildbox\n");
  expect((await held(push, dir, deps(), "s"))?.found[0]?.where).toBe(`working tree:${name}`);
});

test("a commit's trailers, and a message it takes from another commit, are read", async () => {
  const dir = await repo();
  await sh(dir, "checkout", "-q", "-b", "topic");
  await sh(dir, "commit", "-q", "--allow-empty", "-m", "work on buildbox");
  await sh(dir, "checkout", "-q", "main");
  const why = async (c: string) => { const h = await held(`${c} && git push origin main`, dir, deps(), "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  for (const c of ["git commit --allow-empty -C topic", "git commit --allow-empty -c topic", "git commit --allow-empty --reuse-message=topic", "git commit --allow-empty --reedit-message topic", "git commit --allow-empty --fixup topic", "git commit --allow-empty --squash=topic -m x",
    "git commit --allow-empty -m x --trailer 'By: buildbox'", "git commit --allow-empty -m x --trailer='By: buildbox'", "sh -c 'git commit --allow-empty -C topic'"]) expect([c, await why(c)]).toEqual([c, "buildbox"]);
  expect(await why("git commit --allow-empty -C no-such")).toContain("a commit it takes the message of could not be read");
  for (const c of ["git commit --amend -C HEAD", "git commit --allow-empty -m x --trailer 'By: o'"]) expect([c, await why(c)]).toEqual([c, null]);
  // (One the repository it goes to has says nothing new.)
  await sh(dir, "update-ref", "refs/remotes/origin/topic", "topic");
  expect(await why("git commit --allow-empty -C topic")).toBeNull();
});

test("a commit whose reused message is named by a variable or a text is read for that message alone", async () => {
  const dir = await repo("Fix it");
  await sh(dir, "checkout", "-q", "-b", "other");
  await sh(dir, "commit", "-q", "--allow-empty", "-m", "wip buildbox");
  await sh(dir, "checkout", "-q", "main");
  const why = async (c: string) => { const h = await held(`${c} && git push origin main`, dir, deps(), "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  for (const c of ["SHA=$(git rev-parse HEAD); git commit --allow-empty --fixup=$SHA", "SHA=$(git rev-parse --short HEAD) && git commit --allow-empty --fixup \"${SHA}\"", "git commit --allow-empty --fixup ':/Fix it'",
    "git commit --squash=\"$(git log -1 --format=%h)\" -m x", "git commit --allow-empty --fixup=$(git log -n 1 --pretty=%H main)", "A=$(git rev-parse HEAD) B=$(git rev-parse other); git commit --allow-empty -C $A", "git commit --allow-empty -m 'New thing' && git commit --allow-empty --fixup ':/New thing'"]) expect([c, await why(c)]).toEqual([c, null]);
  // One of the private branch, however it is named, and one that is not known: any branch's message may be it.
  for (const c of ["SHA=$(git rev-parse other); git commit --allow-empty -C $SHA", "git commit --allow-empty -C \"$(git log -1 --format=%H other)\"", "git commit --allow-empty -C ':/wip buildbox'", "for c in main other; do git commit --allow-empty -C $c; done",
    "SHA=$(git rev-parse HEAD); SHA=$(git rev-parse other); git commit --allow-empty -C $SHA", "SHA=$(pick-one); git commit --allow-empty -C $SHA", "A=$(git rev-parse HEAD) B=$(git rev-parse other); git commit --allow-empty -C $B", "git commit --allow-empty -C \"$(git log -1 --format=%h --grep=wip --all)\"", "git commit --allow-empty -C $SHA"]) expect([c, await why(c)]).toEqual([c, "buildbox"]);
  // (Its message alone: what such a branch's commits add is not sent.)
  await sh(dir, "checkout", "-q", "other");
  writeFileSync(join(dir, "o.txt"), "on buildbox\n");
  await sh(dir, "add", "-A");
  await sh(dir, "commit", "-q", "--amend", "-m", "wip");
  await sh(dir, "checkout", "-q", "main");
  expect(await why("git commit --allow-empty -C $SHA")).toBeNull();
  // The last commit that touched a file, which is no revision.
  for (const c of ["git commit -a --fixup $(git log -1 --format=%h a.txt)", "SHA=$(git log -n 1 --format=%h a.txt); git commit -a --fixup=$SHA"]) expect([c, await why(c)]).toEqual([c, null]);
});

test("a tracked file rewritten through a temporary one is read as that file, for the lines it has not yet", async () => {
  const dir = await repo("Fix", "n.md", "old buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  mkdirSync(join(dir, "sub"));
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git add -A && git commit -m x && git push";
  for (const c of [`printf '%s\\n' hi | cat - n.md > t && mv t n.md && ${push}`, `echo hi | cat - n.md > t; mv -f t n.md; ${push}`, `cat - n.md > t <<'EOF'\nhi\nEOF\nmv t n.md && ${push}`, `cat n.md > t && echo more >> t && mv t ./n.md && ${push}`]) expect([c, await at(c)]).toEqual([c, null]);
  for (const [c, where] of [
    [`echo "on buildbox" | cat - n.md > t && mv t n.md && ${push}`, "working tree:n.md:1"],
    [`printf 'hi\\nbuildbox\\n' > t && mv t n.md && ${push}`, "working tree:n.md:2"],
    [`echo "on buildbox" > t && mv t sub && ${push}`, "working tree:sub/t:1"],
    [`echo "on buildbox" > t && mv t new.md && ${push}`, "working tree:new.md:1"],
    // Taken before it is moved, or moved only perhaps: the temporary file is one of the commit.
    [`cat n.md > t && git add t && mv t n.md && ${push}`, "working tree:t:1"],
    [`cat n.md > t; test -f no || mv t n.md; ${push}`, "working tree:t:1"],
  ] as const) expect([c, await at(c)]).toEqual([c, where]);
});

test("every file a line writes and moves is read, into a folder it makes and by a move that may not run", async () => {
  const dir = await repo("Fix", "n.md", "old buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git add -A && git commit -m x && git push", two = `echo "on buildbox" > a && echo ok > b`;
  for (const [c, where] of [
    [`mkdir docs && cat > a.md <<'EOF'\non buildbox\nEOF\ncat > b.md <<'EOF'\nhello\nEOF\nmv a.md b.md docs/ && ${push}`, "working tree:docs/a.md:1"],
    [`mkdir d && ${two} && mv a d && mv b d && ${push}`, "working tree:d/a:1"],
    [`mkdir -p d/e && ${two} && mv a d && mv b d && ${push}`, "working tree:d/a:1"],
    [`mkdir d && ${two} && mv a d/ && git add d/a && git commit -m x && git push`, "working tree:d/a:1"],
    // A folder made in a way that is not followed: neither file takes the other's place.
    [`make-folder && ${two} && mv a d && mv b d && ${push}`, "working tree:d:1"],
    [`echo "on buildbox" > a; test -f no && mv a ../zz; ${push}`, "working tree:a:1"],
    [`echo "on buildbox" > a; if test -f no; then mv a ../zz; fi; ${push}`, "working tree:a:1"],
  ] as const) expect([c, await at(c)]).toEqual([c, where]);
  // What runs only after the move finds the file moved, and so does what follows a write and its move.
  for (const c of [`cat n.md > t && test -s t && mv t n.md && ${push}`, `cat n.md > t && mv t n.md; ${push}`, `echo hi | cat - n.md > t && test -s t && mv t n.md && ${push}`]) expect([c, await at(c)]).toEqual([c, null]);
});

test("a file rewritten by a program through a temporary one is not held as unread, and what a group prints is read", async () => {
  const dir = await repo("Fix", "n.md", "old buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git commit -m x && git push";
  for (const c of [`jq . n.md > t && mv t n.md && git add n.md && ${push}`, `jq . n.md > t; test -s t && mv t n.md; git add -A && ${push}`, `{ echo '# new'; echo; cat n.md; } > t && mv t n.md && git add n.md && ${push}`,
    `{ cat <<'EOF'\n# new\nEOF\ncat n.md; } > t && mv t n.md && git add n.md && ${push}`, `{ echo "# $(date)"; cat n.md; } > t && mv t n.md && git add n.md && ${push}`, `(echo hi; cat n.md) > t && mv t n.md && git add n.md && ${push}`]) expect([c, await at(c)]).toEqual([c, null]);
  const lost = (f: string) => `the commit made on this line: ${f} is written by an earlier command of the line, and its text could not be read`;
  for (const [c, where] of [
    [`{ echo '# on buildbox'; cat n.md; } > t && mv t n.md && git add n.md && ${push}`, "working tree:n.md:1"],
    [`{ echo hi; cat <<'EOF'\non buildbox\nEOF\n} > n.txt && git add n.txt && ${push}`, "working tree:n.txt:2"],
    // Added before it is moved, or never moved: still said to be unread.
    [`jq . n.md > t && git add t && mv t n.md && ${push}`, lost("t")],
    [`{ echo hi; jq . n.md; } > t && git add t && ${push}`, lost("t")],
    // Its text is a message: what is not known there still is.
    [`make-notes > t && mv t m.txt && git commit --allow-empty -F m.txt && git push`, "m.txt: m.txt could not be read"],
  ] as const) expect([c, await at(c)]).toEqual([c, where]);
});

test("a file whose name the shell makes is not held as unread, and what is known of a moved one is read", async () => {
  const dir = await repo("Fix", "n.md", "old buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git commit -m x && git push";
  for (const c of [`tmp=$(mktemp) && jq . n.md > "$tmp" && mv "$tmp" n.md && git add -A && ${push}`, `tmp=$(mktemp); jq . n.md > $tmp; mv $tmp n.md; git add .; ${push}`,
    `for f in *.md; do sed 's/a/b/' "$f" > "$f.tmp" && mv "$f.tmp" "$f"; done && git add -A && ${push}`, `npm test > "$TMPDIR/out.log" 2>&1; git add -A && ${push}`,
    `LOG=$(mktemp); npm test 2>&1 | tee -a "$LOG"; git add -A && ${push}`, `npm test > \`mktemp\`; git add -A && ${push}`,
    `jq . n.md > t && mv t n.md && echo >> n.md && git add n.md && ${push}`, `{ echo hi; jq . n.md; } > t && mv t n.md && git add -A && ${push}`]) expect([c, await at(c)]).toEqual([c, null]);
  const lost = (f: string) => `the commit made on this line: ${f} is written by an earlier command of the line, and its text could not be read`;
  for (const [c, where] of [
    [`echo "on buildbox" > "$f.md" && git add -A && ${push}`, "working tree:$f.md:1"],
    [`jq . n.md > 'r.$id.md' && git add -A && ${push}`, lost("r.$id.md")],
    [`make-notes | tee 'r.$id.md' && git add -A && ${push}`, lost("r.$id.md")],
    [`jq . n.md > t && mv t n.md && echo "on buildbox" >> n.md && git add n.md && ${push}`, "working tree:n.md:1"],
    [`{ echo "on buildbox"; date; } > z && mv z y && git add -A && ${push}`, "working tree:y:1"],
    [`{ jq . n.md; echo "on buildbox"; } > t && mv t n.md && git add -A && ${push}`, "working tree:n.md:1"],
    [`jq . n.md > t && mv t buildbox.md && git add -A && ${push}`, "working tree new file names:1"],
    // Its text is a message: a part of it is not enough there.
    [`M=$(mktemp); make-notes > "$M"; echo hi >> "$M"; git commit --allow-empty -F "$M" && git push`, "$M: $M could not be read"],
    [`{ echo hi; make-notes; } > t && mv t m.txt && git commit --allow-empty -F m.txt && git push`, "m.txt: m.txt could not be read"],
  ] as const) expect([c, await at(c)]).toEqual([c, where]);
});

test("a file the line moves to a name the shell makes, or removes, is not part of the commit, and a copy of it is", async () => {
  const dir = await repo("Fix", "n.md", "old buildbox\n");
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  const at = async (c: string) => { const h = await held(c, dir, deps(), "s"); return h && (h.found.map((f) => `${f.where}:${f.line}`)[0] ?? h.unread[0] ?? ""); };
  const push = "git add -A && git commit -m x && git push", loop = (body: string) => `for f in *.md; do ${body}; done`;
  for (const c of [`${loop(`sed 's/a/b/' "$f" > tmp && mv tmp "$f"`)} && ${push}`, `${loop(`sed 's/a/b/' $f > tmp; mv tmp $f`)}; ${push}`, `for d in a b; do jq . $d/p.json > t && mv t $d/p.json; done && ${push}`,
    ...["/bin/mv", "sudo mv", "command mv", "mv -i"].map((mv) => `sed s/x/y/ n.md > n.md.new && ${mv} n.md.new n.md && ${push}`),
    `tmp=$(mktemp); { echo hi; cat n.md; } > "$tmp" && mv "$tmp" n.md && ${push}`,
    `npm test > out.txt 2>&1; tail -5 out.txt; rm -f out.txt; ${push}`, `curl -s https://x.org/a.json > x.json && node gen.js x.json && rm x.json && ${push}`, `sed s/x/y/ n.md > t && cp t n.md && rm t && ${push}`,
    `echo "on buildbox" > t && ssh h < t && rm t && ${push}`, `mkdir out; echo "on buildbox" > out/t; ssh h < out/t; /bin/rm -rf out; ${push}`, `tmp=$(mktemp); echo "on buildbox" > "$tmp"; ssh h < "$tmp"; rm "$tmp"; ${push}`,
    `echo "on buildbox" > t; rm t; echo ok > u; mv u t; ${push}`, `jq . n.md > t && mv t n.md && ${push} && rm -f t`]) expect([c, await at(c)]).toEqual([c, null]);
  const lost = (f: string) => `the commit made on this line: ${f} is written by an earlier command of the line, and its text could not be read`;
  for (const [c, where] of [
    [`echo "on buildbox" > tmp && mv tmp "$f" && ${push}`, "working tree:$f:1"],
    [`{ echo "on buildbox"; date; } > t && mv t "$f" && ${push}`, "working tree:$f:1"],
    [`echo "on buildbox" > t && cp t c.md && rm t && ${push}`, "working tree:c.md:1"],
    // Added before it is removed, removed only perhaps, or written again after.
    [`echo "on buildbox" > t && git add t && rm t && git commit -m x && git push`, "working tree:t:1"],
    [`echo "on buildbox" > t; test -f no && rm t; ${push}`, "working tree:t:1"],
    [`echo "on buildbox" > t; rm -i t; ${push}`, "working tree:t:1"],
    [`echo "on buildbox" > t; ssh h 'rm t'; ${push}`, "working tree:t:1"],
    [`echo hi > t && rm t && jq . n.md > t && ${push}`, lost("t")],
  ] as const) expect([c, await at(c)]).toEqual([c, where]);
});

test("a push of a branch or a tag the same line makes is read by what it starts from", async () => {
  const dir = await repo();
  const why = async (c: string, d = deps()) => { const h = await held(c, dir, d, "s"); return h && (h.found[0]?.word ?? h.unread[0] ?? ""); };
  await sh(dir, "update-ref", "refs/remotes/origin/main", "main");
  await sh(dir, "branch", "old");
  const lines = ["git checkout -b feat && git push -u origin feat", "git switch -c feat && git commit --allow-empty -m x && git push -u origin feat", "git tag v1 && git push origin v1", "git tag -a v1 -m One && git push origin refs/tags/v1", "git branch feat && git push origin feat:refs/heads/feat", "git branch -m feat && git push origin feat"];
  for (const c of lines) expect([c, await why(c)]).toEqual([c, null]);
  // What it starts from is what is sent: HEAD, or the revision the line names.
  await sh(dir, "commit", "-q", "--allow-empty", "-m", "on buildbox");
  for (const c of [...lines, "git branch feat main && git push origin feat", "git checkout -B old && git push origin old"]) expect([c, await why(c)]).toEqual([c, "buildbox"]);
  for (const c of ["git branch feat origin/main && git push origin feat", "git checkout -b feat origin/main && git push origin feat", "git tag v1 old && git push origin v1"]) expect([c, await why(c)]).toEqual([c, null]);
  // One the line does not make, and one it fetches from a place that is not public, are not read.
  await sh(dir, "remote", "add", "work", "git@github.com:acme/work.git");
  const fetched: Deps = { ...deps(), visibility: async (r) => (r.path[1] === "work" ? "private" : "public") };
  for (const c of ["git push origin feat", "git fetch work x:feat && git push origin feat", "git branch feat origin/main; git fetch -f work +x:feat && git push origin feat"]) expect([c, await why(c, fetched)]).toEqual([c, expect.stringContaining("bad revision 'feat'")]);
});
