import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1360), height: 900 } });

test("（US-088）PC の会話の設定で切り替えて、同じ履歴と作業場所で次の指示を届ける", async ({
  page,
  request,
}) => {
  const path = mkdtempSync(join(process.env.SUKUNA_E2E_HOME!, "conversation-provider-"));
  execFileSync("git", ["-C", path, "init", "-b", "main"]);
  execFileSync("git", [
    "-C",
    path,
    "-c",
    "user.name=E2E",
    "-c",
    "user.email=e2e@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-qm",
    "initial",
    "--allow-empty",
  ]);
  const registration = await request.post("/api/projects", { data: { path } });
  await expect(registration).toBeOK();
  const { project } = (await registration.json()) as { project: { id: string } };
  const created = await request.post("/api/conversations", {
    data: { projectId: project.id, workspace: { kind: "new_worktree", name: "provider-worktree" } },
  });
  await expect(created).toBeOK();
  const { conversation } = (await created.json()) as {
    conversation: { id: string; worktree: { name: string } };
  };
  const url = `/conversations/${conversation.id}`;
  await page.goto(url);
  const keyboard = page
    .getByRole("region", { name: /^会話:/ })
    .getByRole("textbox", { name: "バッファ" });
  await expect(keyboard).toBeFocused();
  const send = async () => {
    await page.keyboard.press("i");
    await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
    await page.keyboard.insertText("会話の切り替えを試す");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");
  };
  await send();
  const previous = page.getByText("Claude Code で会話の前提を整理しました。", { exact: true });
  await expect(previous).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press(",");
  const dialog = page.getByRole("dialog", { name: "会話の設定" });
  const select = dialog.getByRole("combobox", { name: "プロバイダー" });
  await expect(select).toBeEnabled();
  await expect(select).toHaveValue("claude");
  await capture(page, "PC で開いた会話の設定");
  await select.selectOption("codex");
  const switchButton = dialog.getByRole("button", { name: "切り替える" });
  await expect(switchButton).toBeEnabled();
  await capture(page, "PC で Codex を選んだ状態");
  const viewport = page.viewportSize()!;
  await page.setViewportSize({ width: 640, height: 330 });
  await select.hover();
  await page.mouse.wheel(0, 450);
  await expect(switchButton).toBeInViewport({ ratio: 1 });
  await switchButton.click();
  await page.setViewportSize(viewport);
  await expect(switchButton).toBeDisabled();
  await expect(select).toHaveValue("codex");
  await expect(keyboard.locator(".cm-kind-separator").filter({ hasText: "Codex" })).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる" }).click();
  await expect(keyboard).toBeFocused();
  await expect(page).toHaveURL(url);
  await send();
  await expect(
    page.getByText("Codex で引き継いだ会話を続けました。", { exact: true }),
  ).toBeVisible();
  await expect(previous).toBeVisible();
  await capture(page, "PC の同じ会話に新旧の返答と区切りが並ぶ");

  await page.keyboard.press("Space");
  await page.keyboard.press("k");
  const worktree = page
    .getByRole("region", { name: "worktree", exact: true })
    .getByRole("option")
    .filter({ hasText: conversation.worktree.name });
  await expect(worktree).toContainText("●");
  await capture(page, "PC の worktree 一覧で元の作業場所が選ばれている");
});
