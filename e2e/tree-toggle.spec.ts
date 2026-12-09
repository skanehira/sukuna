import { expect, test, type Locator } from "@playwright/test";
import { capture } from "./evidence";

test.use({ viewport: { width: 1440, height: 900 } });

const left = async (locator: Locator) => (await locator.boundingBox())!.x;
const right = async (locator: Locator) => {
  const box = (await locator.boundingBox())!;
  return box.x + box.width;
};

test("（US-024）Space m を押すと左のツリーが閉じて主のウィンドウが左端まで広がり、再読み込みしても閉じたまま出る。もう一度 Space m を押すとツリーが開く", async ({
  page,
}) => {
  await page.goto("/");
  const inbox = page.getByRole("region", { name: "一覧", exact: true });
  const tree = page.getByRole("region", { name: "sukuna", exact: true });
  await expect(inbox.getByRole("listbox")).toBeFocused();
  await expect(tree).toBeVisible();
  const rowLeft = await left(tree.locator("../.."));
  expect(Math.abs((await left(inbox)) - (await right(tree)))).toBeLessThanOrEqual(1);
  await capture(page, "ツリーを開いた一覧");

  await page.keyboard.press(" ");
  await page.keyboard.press("m");
  await expect(tree).toHaveCount(0);
  await expect.poll(async () => Math.abs((await left(inbox)) - rowLeft)).toBeLessThanOrEqual(1);
  await expect(inbox.getByRole("listbox")).toBeFocused();
  await capture(page, "Space m でツリーを閉じ、一覧が左端まで広がった状態");

  await page.reload();
  await expect(inbox.getByRole("listbox")).toBeFocused();
  await expect(tree).toHaveCount(0);
  expect(Math.abs((await left(inbox)) - rowLeft)).toBeLessThanOrEqual(1);
  await capture(page, "再読み込みしてもツリーを閉じたままの一覧");

  await page.keyboard.press(" ");
  await page.keyboard.press("m");
  await expect(tree).toBeVisible();
  await expect
    .poll(async () => Math.abs((await left(inbox)) - (await right(tree))))
    .toBeLessThanOrEqual(1);
  await capture(page, "もう一度 Space m でツリーを開いた一覧");
});
