import { expect, test, type Locator } from "@playwright/test";
import { capture } from "./evidence";

test.use({
  viewport: { width: 1000, height: 900 },
  launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] },
});

async function shownImage(dialog: Locator, name: string): Promise<string> {
  await expect(dialog).toHaveAccessibleName(name);
  const image = dialog.getByRole("img", { name });
  await expect
    .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), {
      timeout: 10_000,
    })
    .toBeGreaterThan(0);
  return (await image.getAttribute("src")) ?? "";
}

type Framed = { framed: string[]; cursor: string | null; inView: boolean };

async function framedImages(row: Locator): Promise<Framed> {
  return row.evaluate((element: HTMLElement) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--color-accent)";
    document.body.append(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    const box = element.getBoundingClientRect();
    const left = box.left + element.clientLeft;
    const right = left + element.clientWidth;
    const items = [...element.querySelectorAll<HTMLElement>(".cm-image-item")];
    const alt = (item: Element) => item.querySelector("img")?.getAttribute("alt") ?? "";
    const framed = items.filter((item) => {
      const style = getComputedStyle(item);
      return style.outlineStyle === "solid" && style.outlineColor === accent;
    });
    const cursor = items.find((item) => item.classList.contains("cm-image-cursor")) ?? null;
    const rect = cursor?.getBoundingClientRect();
    return {
      framed: framed.map(alt),
      cursor: cursor ? alt(cursor) : null,
      inView: rect !== undefined && rect.left >= left && rect.right <= right,
    };
  });
}

async function rangeImages(row: Locator): Promise<{ selected: string[]; cursor: string | null }> {
  return row.evaluate((element: HTMLElement) => {
    const alt = (item: Element) => item.querySelector("img")?.getAttribute("alt") ?? "";
    const items = [...element.querySelectorAll(".cm-image-item")];
    const cursor = items.find((item) => item.classList.contains("cm-image-cursor"));
    return {
      selected: items.filter((item) => item.classList.contains("cm-image-selected")).map(alt),
      cursor: cursor ? alt(cursor) : null,
    };
  });
}

test("（US-014）画像が 3 枚あるツールの結果を開くと、画像が横に 1 列に並ぶ。並びに入りきらないときは、l を押すたびに次の画像が選ばれ、選んだ画像の全体が見えるところまで並びが横に動く。3 枚目で Enter を押すと、モーダルに「画像 3 / 3」が出る。Ctrl+p で 2 枚目、1 枚目に替わり、1 枚目ではそれ以上替わらず、Ctrl+n で 2 枚目に戻る。Esc で閉じると、3 枚目の画像が選ばれたまま残る", async ({
  page,
}) => {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("n");
  const switcher = page.getByRole("region", { name: "会話を始める・切り替える" });
  await expect(switcher.getByText("shop-api で会話を始める", { exact: true })).toBeVisible();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.type("画面のスクリーンショットを 3 枚撮って");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");

  const lines = conversation.locator(".cm-line");
  await expect(lines.filter({ hasText: "ツールの実行を表示 (1 件)" })).toBeVisible();
  await page.keyboard.press("/");
  await page.keyboard.type("ツールの実行を表示");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(lines.filter({ hasText: "結果を表示 (1 行・画像 3 件)" })).toBeVisible();
  await page.keyboard.press("/");
  await page.keyboard.type("結果を表示");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");

  const row = conversation.locator(".cm-line.cm-kind-image");
  const images = row.getByRole("img");
  await expect(images).toHaveCount(3);
  for (const image of await images.all())
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), {
        timeout: 10_000,
      })
      .toBeGreaterThan(0);
  const layout = await row.evaluate((element: HTMLElement) => {
    const scroller = element.closest(".cm-scroller")!;
    const tops = [...element.querySelectorAll(".cm-image-item")].map(
      (item) => item.getBoundingClientRect().top,
    );
    return {
      rowOverflows: element.scrollWidth > element.clientWidth,
      bodyOverflows: scroller.scrollWidth > scroller.clientWidth,
      scrollbar: element.offsetHeight > element.clientHeight,
      topsAligned: tops.length === 3 && tops.every((top) => top === tops[0]),
    };
  });
  expect(layout).toEqual({
    rowOverflows: true,
    bodyOverflows: false,
    scrollbar: true,
    topsAligned: true,
  });
  await capture(page, "画像 3 枚が横に並び、3 枚目が右にはみ出した状態");

  await page.keyboard.press("j");
  await page.keyboard.press("j");
  await expect
    .poll(() => framedImages(row))
    .toEqual({
      framed: ["画像 1 / 3"],
      cursor: "画像 1 / 3",
      inView: true,
    });
  await page.keyboard.press("l");
  await expect
    .poll(() => framedImages(row))
    .toEqual({
      framed: ["画像 2 / 3"],
      cursor: "画像 2 / 3",
      inView: true,
    });
  await capture(page, "l で 2 枚目の画像を選んだ状態");
  await page.keyboard.press("l");
  await expect
    .poll(() => framedImages(row))
    .toEqual({
      framed: ["画像 3 / 3"],
      cursor: "画像 3 / 3",
      inView: true,
    });

  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  const three = await shownImage(dialog, "画像 3 / 3");
  await capture(page, "3 枚目で Enter を押してモーダルに画像 3 / 3 が出た状態");
  await page.keyboard.press("Control+p");
  const two = await shownImage(dialog, "画像 2 / 3");
  await page.keyboard.press("Control+p");
  const one = await shownImage(dialog, "画像 1 / 3");
  await page.keyboard.press("Control+p");
  await expect(dialog).toHaveAccessibleName("画像 1 / 3");
  await page.keyboard.press("Control+n");
  const back = await shownImage(dialog, "画像 2 / 3");
  expect({
    distinct: new Set([one, two, three]).size,
    back: back === two,
    cursor: (await framedImages(row)).cursor,
  }).toEqual({ distinct: 3, back: true, cursor: "画像 3 / 3" });

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() => framedImages(row))
    .toEqual({
      framed: ["画像 3 / 3"],
      cursor: "画像 3 / 3",
      inView: true,
    });
  await capture(page, "Esc でモーダルを閉じ、3 枚目の画像が選ばれたまま残った状態");

  await page.keyboard.press("j");
  await expect.poll(() => framedImages(row)).toEqual({ framed: [], cursor: null, inView: false });
  await page.keyboard.press("k");
  await expect
    .poll(() => framedImages(row))
    .toEqual({
      framed: ["画像 2 / 3"],
      cursor: "画像 2 / 3",
      inView: true,
    });

  await page.keyboard.press("/");
  await page.keyboard.type("Took 3");
  await page.keyboard.press("Enter");
  await page.keyboard.press("0");
  await page.keyboard.press("v");
  await page.keyboard.press("j");
  await expect
    .poll(() => rangeImages(row))
    .toEqual({ selected: ["画像 1 / 3", "画像 2 / 3"], cursor: "画像 2 / 3" });
  await capture(page, "本文の行から v で並びに入り、範囲が 1 枚目と 2 枚目の画像まで残った状態");
});
