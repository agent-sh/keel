import { expect, test } from "bun:test";
import { adding, inTurn, moveUp, without } from "./in-turn.ts";

test("a save waits for the one before it, and goes on after a refused one", async () => {
  const turn = inTurn();
  let list = ["a", "b", "c"];
  const save = (next: (now: string[]) => string[], refused = false) => turn(async () => {
    const sent = next(list);
    await Bun.sleep(1);
    if (refused) throw new Error("refused");
    list = sent;
  });
  const [, no] = await Promise.allSettled([save((l) => without(l, "a")), save((l) => [...l, "x"], true), save((l) => without(l, "b"))]);
  expect(no.status).toBe("rejected");
  expect(list).toEqual(["c"]);
});

test("a row's item is found again in a list that changed", () => {
  const rule = (role: string) => ({ role, minutes: 10 });
  const list = [rule("a"), rule("b"), rule("b"), rule("c")];
  expect(without(list, rule("b"))).toEqual([rule("a"), rule("b"), rule("c")]);
  expect(without(list, rule("gone"))).toEqual(list);
  expect(adding(list, rule("d"))).toEqual([...list, rule("d")]);
  expect(adding(list, rule("c"))).toEqual(list);
  expect(moveUp(list, rule("c"))).toEqual([rule("a"), rule("b"), rule("c"), rule("b")]);
  expect(moveUp(list, rule("a"))).toEqual(list);
  expect(moveUp(list, rule("gone"))).toEqual(list);
});
