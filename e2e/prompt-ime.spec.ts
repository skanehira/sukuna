import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { capture } from "./evidence";
import { startInProjectDirectory } from "./start-conversation";

test.use({ viewport: { width: Number(process.env.UI_VIEWPORT_WIDTH ?? 1440), height: 900 } });

test.beforeAll(() => {
  const configured = process.env.SUKUNA_ANTHY_DIC;
  const candidates = configured
    ? [configured]
    : [
        join(homedir(), ".local/share/anthy-unicode/anthy.dic"),
        join(homedir(), ".nix-profile/share/anthy-unicode/anthy.dic"),
        "/opt/homebrew/share/anthy-unicode/anthy.dic",
        "/usr/local/share/anthy-unicode/anthy.dic",
        "/usr/share/anthy-unicode/anthy.dic",
      ];
  if (!candidates.some((path) => existsSync(path)))
    throw new Error(
      "anthy-unicode の辞書が見つかりません。SUKUNA_ANTHY_DIC に anthy.dic のパスを指定してから流してください",
    );
});

async function openConversationPrompt(page: Page) {
  await page.goto("/");
  await expect(
    page.getByRole("region", { name: "一覧", exact: true }).getByRole("listbox"),
  ).toBeFocused();
  await startInProjectDirectory(page, "shop-api");
  await expect(page).toHaveURL(/\/conversations\/[^/?]+$/);
  const conversation = page.getByRole("region", { name: /^会話: / });
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  return conversation;
}

const candidates = (page: Page) => page.getByRole("listbox", { name: "日本語入力の候補" });
const preedit = (page: Page) => page.locator(".cm-ime-preedit");

test("（US-085）入力欄の Insert で Ctrl+j を押し、nihongo と打って Space で変換し Enter で確定すると、入力欄の本文に「日本語」が入り、送るとその文が会話の開発者の発言に出る", async ({
  page,
}) => {
  const conversation = await openConversationPrompt(page);
  const prompt = page.getByRole("textbox", { name: "指示", exact: true });
  await page.keyboard.press("Control+j");
  await expect(page.getByRole("status").getByText("INSERT あ", { exact: true })).toBeVisible();
  await page.keyboard.type("nihongo");
  await expect(candidates(page)).toBeVisible();
  await capture(page, "nihongo と打ち、未確定の文字と自動の候補が出た状態");
  await page.keyboard.press("Space");
  await expect(candidates(page)).toBeHidden();
  await expect(preedit(page)).toHaveText("日本語");
  await capture(page, "Space で変換した状態");
  await page.keyboard.press("Enter");
  await expect(prompt).toHaveText("日本語");
  await expect(preedit(page)).toHaveCount(0);
  await capture(page, "Enter で確定し、本文に入った状態");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(conversation.locator(".cm-kind-speaker")).toHaveCount(1);
  await expect(conversation.getByText("日本語", { exact: true })).toBeVisible();
  await capture(page, "送った文が会話の開発者の発言に出た状態");
});

test("（US-085）変換で文節を伸ばして 1 文節にし、候補を選び直して確定してから、画面を読み込み直して同じ読みを変換すると、確定したときと同じ文が 1 つの文節で出る", async ({
  page,
}) => {
  const saved: string[] = [];
  page.on("requestfinished", (request) => {
    if (request.method() === "PUT" && request.url().endsWith("/api/ime/learning"))
      saved.push(request.postData() ?? "");
  });
  const reading = "すまほ";
  const segments = preedit(page).locator(":scope > span");
  const conversation = await openConversationPrompt(page);
  await page.keyboard.press("Control+j");
  await page.keyboard.type("sumaho");
  await expect(candidates(page)).toBeVisible();
  await page.keyboard.press("Space");
  await expect(candidates(page)).toBeHidden();
  await expect.poll(() => segments.count()).toBeGreaterThan(1);
  const ordinary = (await preedit(page).textContent()) ?? "";
  await capture(page, "sumaho を変換し、2 つ以上の文節に分かれた状態");
  for (let press = 0; press < reading.length && (await segments.count()) > 1; press++)
    await page.keyboard.press("Control+o");
  await expect(segments).toHaveCount(1);

  await page.keyboard.press("Space");
  const options = candidates(page).getByRole("option");
  let chosen = reading;
  for (let index = 1; chosen === reading || chosen === ordinary; index++) {
    if (index > 1) await page.keyboard.press("Control+n");
    await expect(options.nth(index)).toHaveAttribute("aria-selected", "true");
    chosen = (await preedit(page).textContent()) ?? "";
  }
  await capture(page, "1 文節にして候補を選び直した状態");
  await page.keyboard.press("Enter");
  await expect(preedit(page)).toHaveCount(0);
  await expect
    .poll(() =>
      saved.some((body) =>
        (JSON.parse(body) as { files: { name: string; content: string }[] }).files.some(
          ({ name, content }) =>
            name === "private_words_default" &&
            Buffer.from(content, "base64").toString("utf8").includes(chosen),
        ),
      ),
    )
    .toBe(true);

  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.reload();
  await expect(conversation.getByRole("textbox", { name: "バッファ" })).toBeFocused();
  await page.keyboard.press("i");
  await expect(page.getByRole("textbox", { name: "指示", exact: true })).toBeFocused();
  await page.keyboard.press("Control+j");
  await page.keyboard.type("sumaho");
  await expect(candidates(page)).toBeVisible();
  await page.keyboard.press("Space");
  await expect(preedit(page)).toHaveText(chosen);
  await expect(segments).toHaveCount(1);
  await capture(page, "読み込み直した後、確定した文が 1 つの文節で出た状態");
});

test("（US-085）入力欄に 3 行書き、3 行目の末尾で日本語入力をオンにして hontou と打つと、候補のウィンドウが 3 行目のすぐ上に出て、ウィンドウの下端が 3 行目の上端にそろい、1 行目と 2 行目に重なる", async ({
  page,
}) => {
  await openConversationPrompt(page);
  await page.keyboard.type("first line");
  await page.keyboard.press("Enter");
  await page.keyboard.type("second line");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Control+j");
  await page.keyboard.type("hontou");
  await expect(candidates(page)).toBeVisible();
  const window = page.getByLabel("日本語入力の候補のウィンドウ", { exact: true });
  await expect
    .poll(() =>
      window.evaluate((element) => {
        const bottom = element.getBoundingClientRect().bottom;
        const preedit = document.querySelector(".cm-ime-preedit")!.getBoundingClientRect();
        return {
          gap: Math.abs(bottom - preedit.top) <= 1,
          belowFrameTop: bottom > element.parentElement!.getBoundingClientRect().top,
        };
      }),
    )
    .toEqual({ gap: true, belowFrameTop: true });
  await capture(page, "3 行目で hontou と打ち、候補のウィンドウが 3 行目のすぐ上に出た状態");
});
