import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, onTestFinished } from "vite-plus/test";
import { App } from "../App";
import { createNotices } from "../shell/notices";
import { Buffer, type BufferHandle } from "./Buffer";
import { BufferController } from "./controller";
import type { KeymapEntry } from "./keymap/registry";
import type { LineInfo } from "./line";

afterEach(() => cleanup());

const urls = ["/images/a.png", "/images/b.png", "/images/c.png"];

async function mount(images: string[], index: number, entries: KeymapEntry[] = []) {
  const notices = createNotices({ schedule: () => () => {} });
  const controller = new BufferController({
    notify: notices.notify,
    keymap: {
      load: async () => ({ version: 1, entries }),
      subscribe: () => () => {},
      save: async () => {},
    },
  });
  const dismiss = (event: KeyboardEvent) => {
    if (event.key === "Escape") notices.dismissError();
  };
  window.addEventListener("keydown", dismiss);
  onTestFinished(() => window.removeEventListener("keydown", dismiss));
  let rightHandle: BufferHandle | undefined;
  const lines: LineInfo[] = [
    { kind: "text", text: "本文", seq: 1, seqLine: 0 },
    {
      kind: "tool",
      text: "画像の行",
      seq: 1,
      open: () => controller.openImageModal(images, index),
    },
    { kind: "text", text: "末尾", seq: 2, seqLine: 0 },
  ];
  render(
    <App
      controller={controller}
      notices={notices}
      main={<Buffer side="main" lines={[{ kind: "text", text: "主" }]} onReady={() => {}} />}
      right={<Buffer side="right" lines={lines} onReady={(handle) => (rightHandle = handle)} />}
    />,
  );
  const right = EditorView.findFromDOM(
    screen.getByRole("region", { name: "関連情報" }).querySelector<HTMLElement>(".cm-editor")!,
  )!;
  act(() => {
    controller.focus("right");
    controller.place("right", 1, 0);
  });
  await act(async () => {
    fireEvent.keyDown(right.contentDOM, { key: "Enter" });
  });
  const press = (key: string, extra = {}) =>
    act(() => {
      fireEvent.keyDown(right.contentDOM, { key, ...extra });
    });
  const shown = () => {
    const dialog = screen.getByRole("dialog");
    return {
      name: dialog.getAttribute("aria-label"),
      src: within(dialog).queryByRole("img")?.getAttribute("src") ?? null,
    };
  };
  return {
    controller,
    notices,
    press,
    shown,
    right: () => rightHandle!,
    content: right.contentDOM,
  };
}

it("画像 3 枚の 2 枚目で開くと Ctrl+n / Ctrl+p で替わって端で止まり、j・Space・:・変換中のキーでは何も起きず、Command を伴うキーはブラウザに渡る", async () => {
  const { controller, press, shown } = await mount(urls, 1);
  const opened = { ...shown(), status: screen.getByRole("status").textContent };
  press("n", { ctrlKey: true });
  const next = shown();
  press("n", { ctrlKey: true });
  const last = shown();
  press("p", { ctrlKey: true });
  press("p", { ctrlKey: true });
  press("p", { ctrlKey: true });
  const first = shown();
  press("j");
  press(" ");
  press(":");
  press("q", { isComposing: true });
  let passed = false;
  act(() => {
    passed = fireEvent.keyDown(document.activeElement!, { key: "r", metaKey: true });
  });
  expect({
    opened,
    next,
    last,
    first,
    after: shown(),
    command: controller.snapshot().command,
    prefix: controller.snapshot().prefix,
    cursor: controller.windowPosition("right")?.line,
    passed,
  }).toEqual({
    opened: {
      name: "画像 2 / 3",
      src: urls[1],
      status: "NORMAL関連情報Ctrl+n 次の画像Ctrl+p 前の画像Esc 閉じる:h ヘルプ",
    },
    next: { name: "画像 3 / 3", src: urls[2] },
    last: { name: "画像 3 / 3", src: urls[2] },
    first: { name: "画像 1 / 3", src: urls[0] },
    after: { name: "画像 1 / 3", src: urls[0] },
    command: null,
    prefix: "",
    cursor: 1,
    passed: true,
  });
});

it.each([
  { name: "Esc", close: (f: Fixture) => f.press("Escape") },
  { name: "Ctrl+[", close: (f: Fixture) => f.press("[", { ctrlKey: true }) },
  { name: "q", close: (f: Fixture) => f.press("q") },
  {
    name: "地を押すこと",
    close: () => {
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("img"));
      expect(screen.getByRole("dialog")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("dialog"));
    },
  },
])(
  "$name で閉じると、開く前のウィンドウの Enter を押した行に戻り、エラーのお知らせは残る",
  async ({ close }) => {
    const fixture = await mount(urls, 1);
    act(() => {
      fixture.notices.notify("保存できません", "error");
      fixture.controller.place("right", 2, 0);
    });
    close(fixture);
    expect({
      dialog: screen.queryByRole("dialog"),
      active: fixture.controller.snapshot().active,
      cursor: fixture.controller.windowPosition("right")?.line,
      error: screen.getByRole("alert", { name: "エラーのお知らせ" }).textContent,
    }).toEqual({ dialog: null, active: "right", cursor: 1, error: "保存できません" });
  },
);
type Fixture = Awaited<ReturnType<typeof mount>>;

it("画像 1 枚で開くとヒントは Esc 閉じるだけで、読み込めない画像では見つからないと出す", async () => {
  const { shown } = await mount(["/images/missing.png"], 0);
  const dialog = screen.getByRole("dialog");
  const loading = dialog.textContent;
  fireEvent.error(within(dialog).getByRole("img"));
  expect({
    name: shown().name,
    loading,
    status: screen.getByRole("status").textContent,
    missing: within(dialog).getByText("画像が見つかりません", { exact: true }).textContent,
  }).toEqual({
    name: "画像 1 / 1",
    loading: "画像 1 / 1読み込み中",
    status: "NORMAL関連情報Esc 閉じる:h ヘルプ",
    missing: "画像が見つかりません",
  });
});

it("画面の URL が変わると閉じる", async () => {
  const { controller, shown } = await mount(urls, 1);
  const before = shown().name;
  await act(async () => {
    await controller.navigate("/conversations/c2");
  });
  expect({ before, after: screen.queryByRole("dialog") }).toEqual({
    before: "画像 2 / 3",
    after: null,
  });
});

it("Esc を割り当て直して q より後ろに並んでも、閉じるキーのヒントは Esc を出す", async () => {
  await mount(["/images/a.png"], 0, [
    { keys: "<Esc>", context: "image-modal", to: null },
    { keys: "<Esc>", context: "image-modal", to: { action: "image.close" } },
  ]);
  expect(screen.getByRole("status").textContent).toBe("NORMAL関連情報Esc 閉じる:h ヘルプ");
});

it("入力欄の画像の段から開いたあいだに入力欄が閉じると、閉じたあとは主のウィンドウへ戻る", async () => {
  const { controller } = await mount(urls, 1);
  act(() => {
    controller.closeImageModal();
    controller.openPrompt({
      label: "指示",
      target: "会話",
      verb: "送る",
      pastedImages: [{ id: "a", url: urls[0] }],
      submit() {},
      close() {},
    });
  });
  await act(async () => {
    await controller.run("win.down");
    await controller.run("prompt.image.open");
  });
  const opened = screen.getByRole("dialog").getAttribute("aria-label");
  act(() => controller.closePrompt());
  act(() => {
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  });
  expect({
    opened,
    dialog: screen.queryByRole("dialog"),
    active: controller.snapshot().active,
  }).toEqual({
    opened: "画像 1 / 1",
    dialog: null,
    active: "main",
  });
});

it("開いているあいだに上に行が増えても、閉じると Enter を押した行に戻る", async () => {
  const { controller, press, right } = await mount(urls, 1);
  await act(async () => {
    right().replace(0, 0, [{ kind: "text", text: "増えた行", seq: 0, seqLine: 0 }]);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  press("Escape");
  const position = controller.windowPosition("right")!;
  expect(controller.windowLines("right")[position.line].text).toBe("画像の行");
});

it("確認を出しているあいだは、画像の行をダブルクリックしてもモーダルは開かない", async () => {
  const { controller, press, content } = await mount(urls, 1);
  press("Escape");
  act(() => {
    controller.confirm("消しますか?", controller.context(), () => {});
  });
  await act(async () => {
    fireEvent.dblClick(content);
  });
  expect({
    dialog: screen.queryByRole("dialog"),
    confirmation: screen.getByLabelText("操作の確認").textContent,
  }).toEqual({ dialog: null, confirmation: "消しますか? (y / n)" });
});
