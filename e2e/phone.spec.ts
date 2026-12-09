import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { capture } from "./evidence";

test("（US-029）スマホで AI の質問に答えるか指示を送ると、AI が続きを行う", async ({
  page,
  request,
}) => {
  const started = await request.post("/api/conversations", {
    data: { projectId: "e2e-shop-api", workspace: { kind: "project" } },
  });
  await expect(started).toBeOK();
  const { conversation } = (await started.json()) as { conversation: { id: string } };
  await expect(
    await request.post(`/api/conversations/${conversation.id}/messages`, {
      data: {
        text: "スマホで期限を決める",
        images: [],
        mode: "send",
        clientMessageId: randomUUID(),
      },
    }),
  ).toBeOK();

  await page.goto("/");
  const decisions = page.getByRole("region", { name: "判断待ち" });
  const row = decisions.getByRole("link").filter({ hasText: "予約の期限はどうしますか?" });
  await expect(row).toBeVisible();
  await capture(page, "一覧の判断待ちに質問を待つ会話が出る");

  await row.click();
  const options = page.getByRole("group", { name: "Q1" });
  await expect(options).toBeVisible();
  await capture(page, "会話を開くと AI の質問が出る");

  await options.getByRole("button", { name: "30 分" }).click();
  await expect(options.getByRole("button", { name: "✓ 30 分" })).toBeVisible();
  await page.getByRole("button", { name: /^回答をまとめて送る/ }).click();
  await expect(page.getByText("期限を 30 分にして進めます。")).toBeVisible();
  await capture(page, "回答を送ると AI が続きを書く");

  await page.getByRole("textbox", { name: "返事" }).fill("スマホから続きを頼む");
  await page.getByRole("button", { name: "送る", exact: true }).click();
  await expect(page.getByText("続きを進めました。")).toBeVisible();
  await capture(page, "指示を送ると AI が続きを書く");
});
