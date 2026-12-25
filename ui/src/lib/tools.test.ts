import { expect, test } from "bun:test";
import { planItems, questions, siteOf, toolLine } from "./tools.ts";

test("a page's address is split at the site the browser goes to", () => {
  expect(siteOf("https://mcp.example.com/connect?id=1", "mcp.example.com")).toEqual(["https://", "mcp.example.com", "/connect?id=1"]);
  // A name before an @ sign is not the site, even when it reads as one.
  expect(siteOf("https://bank.example@evil.test/login", "evil.test")).toEqual(["https://bank.example@", "evil.test", "/login"]);
  expect(siteOf("https://evil.test@evil.test/", "evil.test")).toEqual(["https://evil.test@", "evil.test", "/"]);
  // The site's name in the path or the query is not the site.
  expect(siteOf("https://a.test/https://b.test", "b.test")).toEqual(["https://a.test/https://b.test", "", ""]);
  expect(siteOf("http://[::1]:8080/x", "[::1]")).toEqual(["http://", "[::1]", ":8080/x"]);
  expect(siteOf("https://only.test", "only.test")).toEqual(["https://", "only.test", ""]);
});

test("a question call the model got wrong is shown with what can be read of it, never a crash", () => {
  for (const name of ["AskUserQuestion", "ask_user", "request_user_input"]) {
    for (const bad of ['[{"question":"a"}]', {}, 3, null, undefined]) expect(questions(name, { questions: bad })).toEqual([]);
    expect(questions(name, undefined)).toEqual([]);
    expect(questions(name, { questions: [null, { question: { a: 1 }, header: 2, options: "x" }, { question: "b", options: [null, { label: 1 }] }] }).map((q) => [q.header, q.question, q.options]))
      .toEqual([[undefined, "", []], ["2", "[object Object]", []], [undefined, "b", [{ label: "1" }]]]);
  }
  expect(questions("AskUserQuestion", { questions: [{ header: "H", question: "Q", options: [{ label: "A", description: "d" }], multiSelect: true }] }))
    .toEqual([{ id: "0", header: "H", question: "Q", options: [{ label: "A", description: "d" }], multi: true }]);
});

test("a call whose input is not the words its tool takes still has a line", () => {
  const cwd = "/w";
  for (const v of [7, ["/w/a.ts"], { a: 1 }]) {
    const said = JSON.stringify(v);
    expect(toolLine("Edit", { file_path: v }, cwd)).toBe(`Editing ${said}`);
    expect(toolLine("list_directory", { dir_path: v }, cwd)).toBe(`Listing ${said}`);
    expect(toolLine("Glob", { pattern: v }, cwd)).toBe(`Finding ${said}`);
  }
  expect(toolLine("Edit", {}, cwd)).toBe("Editing");
  expect(planItems("TodoWrite", { todos: [{ content: "a", status: "in_progress", activeForm: { a: 1 } }, { content: "b", status: "pending" }] }).map((i) => i.active)).toEqual(['{"a":1}', undefined]);
});
