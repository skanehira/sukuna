import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture } from "./evidence";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

function harnessRepository(path: string) {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", path, "-c", "user.name=E2E", "-c", "user.email=e2e@example.test", ...args],
      { encoding: "utf8" },
    ).trim();
  mkdirSync(join(path, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(path, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "harness", version: "0.1.0" }),
  );
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "harness");
  return {
    commit: git("rev-parse", "HEAD"),
    addCommit: () => {
      writeFileSync(join(path, "README.md"), "updated");
      git("add", "README.md");
      git("commit", "-qm", "update");
      return git("rev-parse", "HEAD");
    },
  };
}

test("（US-086）設定の画面のハーネスの行にリポジトリを書いて Enter を押すと、ハーネスの版の行に取得した版とコミットが出る", async ({
  page,
}) => {
  const path = mkdtempSync(join(tmpdir(), "sukuna-harness-"));
  const { commit, addCommit } = harnessRepository(path);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.goto("/settings");
    const settings = page.getByRole("region", { name: "設定" });
    const version = settings
      .getByRole("option")
      .filter({ has: page.getByText("ハーネスの版", { exact: true }) });
    await expect(version).toBeVisible();
    await expect(settings.getByRole("listbox")).toBeFocused();
    await capture(page, "設定の画面を開いた");

    await page.keyboard.press("/");
    await page.keyboard.insertText("ハーネス");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const input = settings.getByRole("textbox", { name: "ハーネス" });
    await expect(input).toBeFocused();
    await input.fill(path);
    await capture(page, "ハーネスの行にリポジトリのパスを書いた");
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname === "/api/settings/harness",
    );
    await page.keyboard.press("Enter");
    expect((await saved).ok()).toBe(true);

    await expect(version).toContainText(commit.slice(0, 7));
    await capture(page, "ハーネスの版の行に取得した版とコミットが出た");
    const next = addCommit();
    await version.getByRole("button", { name: "ハーネスを更新する" }).click();
    await expect(version).toContainText(next.slice(0, 7));
    await expect(version.getByRole("status")).toBeVisible();
    await capture(
      page,
      "版番号を変えずに取得元へコミットを追加し、更新すると新しいコミットと結果が出た",
    );
    expect(errors).toEqual([]);
  } finally {
    await page.request.put("/api/settings/harness", { data: { repository: null } });
    rmSync(path, { recursive: true, force: true });
  }
});
