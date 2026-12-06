import { expect, type Page } from "@playwright/test";

export function conversationStarter(page: Page) {
  const dialog = page.getByRole("dialog", { name: "会話を始める" });
  return {
    dialog,
    field: dialog.getByRole("combobox", { name: "プロジェクト" }),
    candidate: (name: string) => dialog.getByRole("option", { name, exact: true }),
  };
}

export async function openConversationStarter(page: Page) {
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const starter = conversationStarter(page);
  await expect(starter.dialog).toBeVisible();
  return starter;
}

export async function startInProjectDirectory(page: Page, project: string) {
  const starter = await openConversationStarter(page);
  await expect(starter.field).toBeFocused();
  await page.keyboard.type(project);
  await expect(starter.candidate(project)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(starter.dialog).toBeFocused();
  await page.keyboard.press("l");
  await page.keyboard.press("Enter");
}
