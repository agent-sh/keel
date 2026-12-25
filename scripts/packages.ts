// The packages a checkout runs with, made to be the ones its own bun.lock names. A worktree's node_modules is often
// a link to another checkout's folder: an install through the link would rewrite the packages of whoever uses that
// folder, and a link kept over another lockfile runs the wrong ones. So nothing is ever installed through a link.
//
//   bun scripts/packages.ts              for work in the checkout (scripts/dev.sh, scripts/smoke.sh): a link that
//                                        holds what the lockfile names stays, any other goes, then `bun install`
//   bun scripts/packages.ts --from DIR   for a build or a check of a commit (the landing queue, .keel/land-install.sh):
//                                        what is there stays when it holds exactly what the lockfile names, else DIR's
//                                        packages are linked when they do, else they are installed from the lockfile
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

type Lock = { workspaces?: Record<string, Record<string, unknown>>; packages?: Record<string, unknown[]>; patchedDependencies?: unknown };
const GROUPS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const json = (path: string) => Bun.JSONC.parse(readFileSync(path, "utf8")) as any;
// "a/@b/c" of the lockfile is node_modules/a/node_modules/@b/c.
const folderOf = (key: string) => key.match(/(?:@[^/]+\/)?[^/]+/g)!.join("/node_modules/");
const named = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith(".")).flatMap((n) => (n.startsWith("@") ? readdirSync(join(dir, n)).map((m) => `${n}/${m}`) : [n]));

// Whether `modules` holds the packages the lockfile of `top` names, each at its version, and no other. A lockfile
// behind its package.json, and a package that is not known by a version (a folder, a git commit), is a no.
export function holds(modules: string, top: string): boolean {
  try {
    const lock = json(join(top, "bun.lock")) as Lock, pkg = json(join(top, "package.json"));
    if (lock.patchedDependencies || Object.keys(lock.workspaces ?? {}).length !== 1) return false;
    if (!GROUPS.every((g) => Bun.deepEquals(lock.workspaces![""]?.[g] ?? {}, pkg[g] ?? {}))) return false;
    const packages = lock.packages ?? {};
    for (const [key, [id, , meta]] of Object.entries(packages) as [string, [string, unknown, { os?: unknown; cpu?: unknown }?]][]) {
      const version = id.slice(id.lastIndexOf("@") + 1), at = join(modules, folderOf(key), "package.json");
      if (!/^\d/.test(version)) return false;
      // (One made for another system is not installed.)
      if (!existsSync(at) && (meta?.os || meta?.cpu)) continue;
      if (json(at).version !== version) return false;
    }
    return named(modules).every((n) => n in packages);
  } catch { return false; } // no folder, no lockfile, a package missing: not what it names
}

if (import.meta.main) {
  const [flag, dir, ...more] = process.argv.slice(2);
  if (more.length || (flag !== undefined && (flag !== "--from" || dir === undefined))) { console.error("usage: bun scripts/packages.ts [--from DIR]"); process.exit(2); }
  const top = resolve(import.meta.dir, ".."), modules = join(top, "node_modules");
  const link = lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink() ? readlinkSync(modules) : undefined;
  if ((link !== undefined || flag) && holds(modules, top)) process.exit(0);
  if (link !== undefined) unlinkSync(modules);
  if (flag) {
    rmSync(modules, { recursive: true, force: true }); // an install leaves the packages the lockfile does not name
    const other = dir ? join(resolve(dir), "node_modules") : "";
    if (other && holds(other, top)) { symlinkSync(other, modules); process.exit(0); }
  }
  if (link !== undefined || flag) console.log(`packages: ${link ? `${link} does not hold` : "nothing here holds"} what bun.lock names: installed into this checkout's own node_modules`);
  const code = await Bun.spawn(["bun", "install", "--silent", ...(flag ? ["--frozen-lockfile"] : [])], { cwd: top, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
  // A failed install leaves the checkout with what it had.
  if (code !== 0 && link !== undefined && !flag) { rmSync(modules, { recursive: true, force: true }); symlinkSync(link, modules); }
  process.exit(code);
}
