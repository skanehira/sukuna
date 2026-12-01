import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { capture } from "./evidence";

async function queueWhileWorking(request: APIRequestContext, queued: string[]) {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  const path = `/api/conversations/${conversation.id}`;
  const send = (text: string) =>
    request.post(`${path}/messages`, {
      data: { text, images: [], mode: "send", clientMessageId: randomUUID() },
    });
  await expect(await send("E2E 預けた指示を直す作業")).toBeOK();
  await expect
    .poll(async () => {
      const state = (await (await request.get(path)).json()) as {
        conversation: { runState: string };
      };
      return state.conversation.runState;
    })
    .toBe("working");
  for (const text of queued) await expect(await send(text)).toBeOK();
  return { conversation, path };
}

test("作業中に預けた指示を ↑ で呼び出して直し、Ctrl+Enter で AI を止めてすぐに届ける", async ({
  page,
  request,
}) => {
  const { conversation } = await queueWhileWorking(request, [
    "BOM 付きのときも確かめて",
    "終わったらテストの件数を教えて",
  ]);

  await page.goto(`/conversations/${conversation.id}`);
  const view = page.getByRole("region", { name: /^会話: / });
  await expect(view.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("書きかけの文");
  await capture(page, "書きかけを書いた入力欄");
  await page.keyboard.press("ArrowUp");
  await expect(
    page.getByRole("textbox", { name: "預けた指示を直す (2 / 2 件目)", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await page.keyboard.press("c");
  await page.keyboard.type("件数と所要時間を教えて");
  await capture(page, "呼び出した 2 件目の指示を直した入力欄");
  await page.keyboard.press("Control+Enter");

  await expect(view.getByText("預けた指示を 2 件受け取りました。", { exact: true })).toBeVisible();
  await capture(page, "直した指示が届き AI が応答した会話");
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toHaveText("書きかけの文");
  await capture(page, "書きかけが残っている入力欄");
});

test("届く前の指示を空にして保存するとエラーのお知らせが出て、それを押すと消え、入力欄で続けて書ける", async ({
  page,
  request,
}) => {
  const { conversation, path } = await queueWhileWorking(request, ["BOM 付きのときも確かめて"]);
  await page.goto(`/conversations/${conversation.id}`);
  await expect(
    page.getByRole("region", { name: /^会話: / }).getByRole("textbox", { name: "バッファ" }),
  ).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  const editor = page.getByRole("textbox", { name: "預けた指示を直す (1 / 1 件目)", exact: true });
  await expect(editor).toBeFocused();
  await page.keyboard.press("Escape");
  await page.keyboard.press("c");
  await page.keyboard.press("c");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  const error = page.getByRole("alert", { name: "エラーのお知らせ" });
  await expect(error).toBeVisible();
  await capture(page, "空にして保存しようとしてエラーのお知らせが出た入力欄");

  await error.click();
  await expect(error).toBeHidden();
  await expect(editor).toBeFocused();
  await capture(page, "エラーのお知らせを押して消した後の入力欄");
  await page.keyboard.press("i");
  await page.keyboard.type("件数を教えて");
  await expect(editor).toHaveText("件数を教えて");
  await capture(page, "続けて書いた入力欄");

  await expect(await request.post(`${path}/stop`)).toBeOK();
});
