// Which backups stay: the newest few, the newest of each recent day, and what they are read over.
import { expect, test } from "bun:test";
import { retained, type Retainable } from "./retain.ts";

const H = 3_600_000;
// In the evening: the backups of the last 14 hours are of the same local day.
const NOW = new Date(2026, 10, 25, 20).getTime();
// Newest first: a restart every four hours, a full backup after most.
const at = (hoursAgo: number, name: string, extra: Partial<Retainable> = {}): Retainable => ({ name, created_ms: NOW - hoursAgo * H, ...extra });

test("a day of restarts keeps the newest two and the newest of each day, with the full backup a delta is read over", () => {
  const list = [at(6, "d-newest", { base: "f-late" }), at(8, "f-late"), at(10, "f-mid"), at(14, "d-old", { base: "f-early" }), at(30, "f-early")];
  expect([...retained(list, NOW, { recent: 2, days: 7 })].sort()).toEqual(["d-newest", "f-early", "f-late"]);
});

test("one backup of each of the last days stays, and none older", () => {
  const list = [at(1, "a"), at(2, "b"), at(25, "c"), at(27, "d"), at(24 * 6 + 3, "e"), at(24 * 8, "old")];
  expect([...retained(list, NOW, { recent: 1, days: 7 })].sort()).toEqual(["a", "c", "e"]);
  expect([...retained(list, NOW, { recent: 1, days: 0 })]).toEqual(["a"]);
});

test("pruned after each of a month of backups, however often they are made, one of each of the last seven days is left", () => {
  const day = (ms: number) => new Date(ms).toDateString();
  for (const every of [1, 3, 4, 6, 8, 12, 24]) {
    let list: Retainable[] = [];
    for (let h = 30 * 24; h >= 0; h -= every) {
      const now = NOW - h * H;
      list.unshift({ name: `h${h}`, created_ms: now });
      const keep = retained(list, now, { recent: 2, days: 7 });
      list = list.filter((b) => keep.has(b.name));
    }
    expect([every, new Set(list.map((b) => day(b.created_ms!))).size]).toEqual([every, 7]);
    expect(list.length).toBeLessThanOrEqual(8);
  }
});

test("the newest backup stays whatever is set, and the newest known whole stays with its base", () => {
  const list = [at(1, "bad"), at(2, "bad2"), at(3, "whole-delta", { newest_whole: true, base: "base" }), at(4, "x"), at(5, "base")];
  expect([...retained(list, NOW, { recent: 0, days: 0 })].sort()).toEqual(["bad", "base", "whole-delta"]);
});

test("a backup with no known time is kept only by count", () => {
  const list = [{ name: "a", created_ms: null }, { name: "b", created_ms: null }];
  expect([...retained(list, NOW, { recent: 1, days: 7 })]).toEqual(["a"]);
});
