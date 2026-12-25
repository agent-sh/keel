// An HTML-only mail read as words: a stranger writes it, so its shape must not cost time.
import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempTree } from "../../test/env.ts";
import { GoogleSource } from "./mail.ts";

const token = join(tempTree("mail-"), "token.json");
writeFileSync(token, JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r" }));

async function read(html: string, from = "a@example.com") {
  const net = spyOn(globalThis, "fetch").mockImplementation((async (url: unknown) =>
    Response.json(String(url).includes("/messages/")
      ? { id: "m", threadId: "t", payload: { mimeType: "text/html", headers: [{ name: "From", value: from }], body: { data: Buffer.from(html).toString("base64url") } } }
      : { access_token: "a", expires_in: 3600 })) as any);
  try { return await new GoogleSource(token).read("m"); } finally { net.mockRestore(); }
}

test("an HTML body reads as its words, without styles, scripts and tags", async () => {
  const m = await read(`<STYLE>p { color: red }</Style><p>Hello&nbsp;<b>you</b></p><script>if (a > b) x("<p>")</script ><script>1</script> 1 < 2`);
  expect(m.body).toContain("Hello you");
  expect((await read("<style>x</style>a<script>y</script><br>b < c")).body).toBe("a b < c");
});

test("a large body or sender of unclosed marks is read in little time", async () => {
  for (const mark of ["<", "<style", "<script>", "<style></script>", "</style", " ", "\n\n<"]) {
    const html = mark.repeat(Math.ceil(1_000_000 / mark.length));
    const t = performance.now();
    await read(html);
    expect([mark, performance.now() - t < 1000]).toEqual([mark, true]);
  }
  expect((await read("x", "<".repeat(200_000))).from.length).toBe(2000);
});
