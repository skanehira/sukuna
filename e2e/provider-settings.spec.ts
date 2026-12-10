import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

async function openSetting(page: Page, label: string) {
  const setting = page
    .getByRole("region", { name: "設定" })
    .getByRole("option")
    .filter({ has: page.getByText(label, { exact: true }) });
  await setting.click();
  await expect(setting).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  return page.getByRole("menu", { name: `${label}の選択肢` });
}

test("プロバイダーを Codex に替えると、モデルの既定と選択肢が替わる", async ({ page }) => {
  const path = join(process.env.SUKUNA_E2E_HOME!, "provider-settings");
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["-C", path, "init", "-b", "main"]);
  const registered = await page.request.post("/api/projects", { data: { path } });
  const { project } = (await registered.json()) as { project: { id: string } };
  await page.request.patch(`/api/projects/${project.id}`, { data: { model: "sonnet" } });

  await page.goto(`/settings?project=${encodeURIComponent(project.id)}`);
  const settings = page.getByRole("region", { name: "設定" });
  await expect(settings.getByRole("listbox")).toBeFocused();
  const providers = await openSetting(page, "プロバイダー");
  await expect(providers.getByRole("menuitemradio", { checked: true })).toBeVisible();
  await capture(page, "Claude Code を使っているプロジェクトのプロバイダーの選択肢");

  await providers.getByRole("menuitemradio", { name: /Codex/ }).click();
  await expect(providers).toBeHidden();
  await expect(settings.getByText("Codex の既定", { exact: true })).toBeVisible();
  await capture(page, "Codex に切り替えた後の設定");

  const models = await openSetting(page, "モデル");
  await expect(models.getByRole("menuitemradio", { checked: true })).toBeVisible();
  await expect(models.getByRole("menuitemradio", { name: /GPT-6.2 Sol/ })).toBeVisible();
  await capture(page, "Codex のモデルの選択肢");
});
