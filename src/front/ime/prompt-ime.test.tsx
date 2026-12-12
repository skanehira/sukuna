import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { EditorView } from "@codemirror/view";
import { Layout } from "../buffer/Layout";
import { BufferController, type PromptSpec } from "../buffer/controller";
import { fakeAnthy } from "./anthy.test-support";
import { createImeEngine } from "./engine";

afterEach(() => cleanup());

const missingMessage = "日本語入力の辞書が見つかりません。Mac に anthy-unicode を入れてください";

async function mount({
  dictionary = true,
  extra = {},
  keymap,
}: {
  keymap?: NonNullable<ConstructorParameters<typeof BufferController>[0]>["keymap"];
  dictionary?: boolean;
  extra?: Partial<PromptSpec>;
} = {}) {
  const anthy = fakeAnthy(
    {
      にほんご: ["日本語", "二本後"],
      かんじ: ["漢字", "感じ"],
      きょう: ["今日"],
      は: ["は"],
      きょうは: ["今日は"],
    },
    { きょうは: [3, 1] },
  );
  const notices: [string, string][] = [];
  const ime = createImeEngine({
    request: async (input) =>
      (input instanceof Request ? input.url : input.toString()) === "/api/ime/dictionary"
        ? dictionary
          ? new Response(new Uint8Array([1]))
          : Response.json(
              { error: { code: "ime_dictionary_missing", message: missingMessage } },
              { status: 404 },
            )
        : Response.json({ files: [] }),
    load: async () => ({ port: anthy.port, learningFiles: () => [] }),
    notify: (message, kind) => notices.push([message, kind]),
    schedule: () => () => {},
  });
  const controller = new BufferController({ ime, keymap });
  const submit = vi.fn();
  const interrupt = vi.fn();
  controller.openPrompt({
    label: "指示",
    target: "会話",
    verb: "送る",
    initialText: "",
    submit,
    interrupt,
    close: vi.fn(),
    ...extra,
  });
  const result = await act(async () =>
    render(
      <StrictMode>
        <Layout controller={controller} main={<div>会話</div>} />
      </StrictMode>,
    ),
  );
  const view = EditorView.findFromDOM(result.container.querySelector<HTMLElement>(".cm-editor")!)!;
  const press = async (key: string, init: Partial<KeyboardEventInit> = {}) => {
    const shiftKey = init.shiftKey ?? /^[A-Z!?]$/.test(key);
    await act(async () => {
      if (init.ctrlKey) fireEvent.keyDown(view.contentDOM, { key: "Control", ctrlKey: true });
      if (shiftKey) fireEvent.keyDown(view.contentDOM, { key: "Shift", ...init, shiftKey });
      fireEvent.keyDown(view.contentDOM, { key, ...init, shiftKey });
    });
  };
  const typeKeys = async (text: string) => {
    for (const char of text) await press(char);
  };
  const label = () =>
    within(screen.getByRole("status")).getByText(/^(NORMAL|INSERT|REPLACE)/).textContent;
  const preedit = () => view.dom.querySelector(".cm-ime-preedit")?.textContent ?? "";
  const focus = () => view.dom.querySelector(".cm-ime-focus")?.textContent ?? "";
  return { controller, view, notices, submit, interrupt, press, typeKeys, label, preedit, focus };
}

describe("日本語入力のオンとオフ", () => {
  it("Ctrl+j で札を「INSERT あ」にし、もう一度押すと「INSERT」に、Normal モードへ移ると「NORMAL」に戻す", async () => {
    const { press, label } = await mount();
    expect(label()).toBe("INSERT");
    await press("j", { ctrlKey: true });
    expect(label()).toBe("INSERT あ");
    await press("j", { ctrlKey: true });
    expect(label()).toBe("INSERT");
    await press("j", { ctrlKey: true });
    await press("Escape");
    expect(label()).toBe("NORMAL");
  });

  it("Normal モードの Ctrl+j では、日本語入力をオンにしない", async () => {
    const { press, label } = await mount();
    await press("Escape");
    await press("j", { ctrlKey: true });
    await press("i");
    expect(label()).toBe("INSERT");
  });

  it("Replace モードの Ctrl+j では、日本語入力をオンにしない", async () => {
    const { press, label } = await mount();
    await press("Escape");
    await press("R");
    await press("j", { ctrlKey: true });
    expect(label()).toBe("REPLACE");
    await press("Escape");
    await press("i");
    expect(label()).toBe("INSERT");
  });

  it("下の段の案内を、オフでは「Ctrl+j 日本語入力」、オンでは「Ctrl+j 日本語入力を止める」にする", async () => {
    const { press } = await mount();
    const hint = () => screen.getByText(/^Esc Normal へ/).textContent;
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力");
    await press("j", { ctrlKey: true });
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
  });

  it("Esc を日本語入力の切り替えに割り当てると、オフでも Normal へ戻るとは案内しない", async () => {
    const { press, label } = await mount({
      keymap: {
        load: async () => ({
          version: 1,
          entries: [
            { context: "prompt-ime", keys: "<C-j>", to: null },
            { context: "prompt-ime", keys: "<Esc>", to: { action: "prompt.ime.toggle" } },
          ],
        }),
        save: vi.fn(),
        subscribe: () => () => {},
      },
    });
    expect(screen.getByText(/Esc 日本語入力/).textContent).toBe("Ctrl+Enter 送る　Esc 日本語入力");
    await press("Escape");
    expect(label()).toBe("INSERT あ");
    expect(screen.getByText(/Esc 日本語入力/).textContent).toBe(
      "Ctrl+Enter 送る　Esc 日本語入力を止める",
    );
  });

  it("日本語入力中は / を補完の開始文字として案内せず、候補選択中は Esc の案内も外す", async () => {
    const { press, typeKeys, label } = await mount({
      extra: {
        completion: {
          sources: [
            {
              char: "/",
              anywhere: false,
              name: "スキル",
              query: () => ({ kind: "items", items: [] }),
            },
          ],
          subscribe: () => () => {},
        },
      },
    });
    const hint = () => screen.getByText(/Ctrl\+j 日本語入力/).textContent;
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　/ スキル　Ctrl+j 日本語入力");
    await press("j", { ctrlKey: true });
    await typeKeys("kanji");
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
    await press("n", { ctrlKey: true });
    expect(hint()).toBe("Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
    await press("Escape");
    expect(label()).toBe("INSERT あ");
    expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
  });

  it("辞書が無ければエラーのお知らせを出してオフに戻し、未確定の文字を読みのまま確定する", async () => {
    const { view, notices, label } = await mount({ dictionary: false });
    await act(async () => {
      fireEvent.keyDown(view.contentDOM, { key: "j", ctrlKey: true });
      fireEvent.keyDown(view.contentDOM, { key: "k" });
      fireEvent.keyDown(view.contentDOM, { key: "a" });
    });
    expect(notices).toEqual([[missingMessage, "error"]]);
    expect(label()).toBe("INSERT");
    expect(view.state.doc.toString()).toBe("か");
  });
});

describe("未確定の文字", () => {
  it("ローマ字はかなにして下線つきで出し、確定するまで本文にも書きかけにも入れない", async () => {
    const { controller, view, press, typeKeys, preedit } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys("nihongo");
    expect(preedit()).toBe("にほんご");
    expect(view.state.doc.toString()).toBe("");
    expect(controller.promptText()).toBe("");
    await press(" ");
    await press("Enter");
    expect(view.state.doc.toString()).toBe("日本語");
    expect(controller.promptText()).toBe("日本語");
    expect(preedit()).toBe("");
  });

  it("; で札を「INSERT A」にして打った文字をそのまま入れ、もう一度押すと「INSERT あ」に戻す", async () => {
    const { press, typeKeys, label, preedit } = await mount();
    await press("j", { ctrlKey: true });
    await press(";");
    expect(label()).toBe("INSERT A");
    await typeKeys("README");
    expect(preedit()).toBe("README");
    await press(";");
    expect(label()).toBe("INSERT あ");
  });

  it("読みを打つと候補のウィンドウに自動の候補を並べ、Ctrl+n で選んだ番号を下の段に出す", async () => {
    const { press, typeKeys } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys("kanji");
    const window = screen.getByRole("listbox", { name: "日本語入力の候補" });
    expect(
      within(window)
        .getAllByRole("option")
        .map((row) => row.textContent),
    ).toEqual(["1漢字", "2感じ"]);
    expect(screen.getByText("2 件").parentElement?.textContent).toBe(
      "2 件Ctrl+n Ctrl+p 選ぶ　Enter 確定",
    );
    await press("n", { ctrlKey: true });
    expect(screen.getByText("1 / 2").parentElement?.textContent).toBe(
      "1 / 2Ctrl+n Ctrl+p 選ぶ　Enter 確定",
    );
  });

  it("候補のウィンドウは未確定の文字の行のすぐ上に枠線の幅を引いた位置で出て、本文をスクロールすると動いた行に合わせて置き直す", async () => {
    const { view, press, typeKeys } = await mount();
    const frame = view.dom.parentElement!.parentElement!;
    const line = { top: 700 };
    vi.stubGlobal("innerHeight", 768);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const spies = [
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
        this: Element,
      ) {
        if (this === frame) return new DOMRect(100, 600, 800, 200);
        if (this === view.scrollDOM) return new DOMRect(100, 640, 800, 140);
        if (this.classList.contains("cm-ime-preedit")) return new DOMRect(130, line.top, 40, 18);
        return new DOMRect(0, 0, 0, 0);
      }),
      vi.spyOn(HTMLElement.prototype, "clientTop", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this === frame ? 1 : 0;
      }),
      vi.spyOn(HTMLElement.prototype, "clientLeft", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this === frame ? 1 : 0;
      }),
    ];
    onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
    const nextFrame = () =>
      act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    const placed = () => {
      const { top, bottom, left, width, visibility } = screen.getByLabelText(
        "日本語入力の候補のウィンドウ",
      ).style;
      return { top, bottom, left, width, visibility };
    };
    await press("j", { ctrlKey: true });
    await typeKeys("kanji");
    await nextFrame();
    const first = placed();
    line.top = 660;
    fireEvent.scroll(view.scrollDOM);
    await nextFrame();
    expect({ first, moved: placed() }).toEqual({
      first: { top: "", bottom: "99px", left: "29px", width: "640px", visibility: "visible" },
      moved: { top: "", bottom: "139px", left: "29px", width: "640px", visibility: "visible" },
    });
  });
});

describe("日本語入力のキー", () => {
  const ctrl = (key: string): [string, Partial<KeyboardEventInit>] => [key, { ctrlKey: true }];
  const space: [string] = [" "];
  it.each([
    {
      name: "変換中の Ctrl+g は読みに戻す",
      reading: "kanji",
      keys: [space, ctrl("g")],
      shown: { doc: "", preedit: "かんじ", focus: "", label: "INSERT あ" },
    },
    {
      name: "変換中の Ctrl+p は前の候補を選ぶ",
      reading: "kanji",
      keys: [space, space, ctrl("p")],
      shown: { doc: "", preedit: "漢字", focus: "漢字", label: "INSERT あ" },
    },
    {
      name: "自動の候補を選んでいるときの Esc は未確定の文字を捨て、Insert に残る",
      reading: "kanji",
      keys: [ctrl("n"), ["Escape"]],
      shown: { doc: "", preedit: "", focus: "", label: "INSERT あ" },
    },
    {
      name: "Ctrl+f は注目する文節を右へ移す",
      reading: "kyouha",
      keys: [space, ctrl("f")],
      shown: { doc: "", preedit: "今日は", focus: "は", label: "INSERT あ" },
    },
    {
      name: "Ctrl+b は注目する文節を左へ移す",
      reading: "kyouha",
      keys: [space, ctrl("f"), ctrl("b")],
      shown: { doc: "", preedit: "今日は", focus: "今日", label: "INSERT あ" },
    },
    {
      name: "Ctrl+o は注目する文節を伸ばす",
      reading: "kyouha",
      keys: [space, ctrl("o")],
      shown: { doc: "", preedit: "今日は", focus: "今日は", label: "INSERT あ" },
    },
    {
      name: "Ctrl+i は注目する文節を縮める",
      reading: "kyouha",
      keys: [space, ctrl("o"), ctrl("i")],
      shown: { doc: "", preedit: "今日は", focus: "今日", label: "INSERT あ" },
    },
    {
      name: "F7 はカタカナで確定する",
      reading: "nihongo",
      keys: [["F7"]],
      shown: { doc: "ニホンゴ", preedit: "", focus: "", label: "INSERT あ" },
    },
    {
      name: "F10 は打ったローマ字のまま確定する",
      reading: "nihongo",
      keys: [["F10"]],
      shown: { doc: "nihongo", preedit: "", focus: "", label: "INSERT あ" },
    },
    {
      name: "Backspace は読みの末尾を 1 文字消す",
      reading: "kyou",
      keys: [["Backspace"]],
      shown: { doc: "", preedit: "きょ", focus: "", label: "INSERT あ" },
    },
    {
      name: "Ctrl+h は読みの末尾を 1 文字消す",
      reading: "kyou",
      keys: [ctrl("h")],
      shown: { doc: "", preedit: "きょ", focus: "", label: "INSERT あ" },
    },
    {
      name: "Ctrl+w は未確定の文字をすべて捨て、この Insert で入れた本文は消さない",
      reading: "ka",
      keys: [["Enter"], ["k"], ["y"], ["o"], ["u"], ctrl("w")],
      shown: { doc: "か", preedit: "", focus: "", label: "INSERT あ" },
    },
    {
      name: "Ctrl+u は未確定の文字をすべて捨て、この Insert で入れた本文は消さない",
      reading: "ka",
      keys: [["Enter"], ["k"], ["y"], ["o"], ["u"], ctrl("u")],
      shown: { doc: "か", preedit: "", focus: "", label: "INSERT あ" },
    },
  ] satisfies {
    name: string;
    reading: string;
    keys: ([string] | [string, Partial<KeyboardEventInit>])[];
    shown: { doc: string; preedit: string; focus: string; label: string };
  }[])("$name", async ({ reading, keys, shown }) => {
    const { view, press, typeKeys, label, preedit, focus } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys(reading);
    for (const [key, init] of keys) await press(key, init);
    expect({
      doc: view.state.doc.toString(),
      preedit: preedit(),
      focus: focus(),
      label: label(),
    }).toEqual(shown);
  });
});

describe("ほかのキーの前の確定", () => {
  it("未確定の文字があって Esc を押すと、確定してから Normal モードへ移る", async () => {
    const { view, press, typeKeys, label } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys("kanji");
    await press(" ");
    await press("Escape");
    expect(view.state.doc.toString()).toBe("漢字");
    expect(label()).toBe("NORMAL");
  });

  it("未確定の文字があって Ctrl+Enter を押すと、確定してからすぐ送る", async () => {
    const { interrupt, press, typeKeys } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys("kanji");
    await press("Enter", { ctrlKey: true });
    expect(interrupt.mock.calls).toEqual([["かんじ"]]);
  });

  it("送り終えるのを待つあいだに打った未確定の文字は、送り終えたときに確定し、入力欄を開いたまま残す", async () => {
    let finish: () => void = () => {};
    const { controller, press, typeKeys } = await mount({
      extra: { interrupt: () => new Promise<void>((resolve) => (finish = resolve)) },
    });
    await press("j", { ctrlKey: true });
    await typeKeys("ka");
    await press("Enter", { ctrlKey: true });
    await typeKeys("ki");
    await act(async () => finish());
    expect([controller.snapshot().prompt !== null, controller.promptText()]).toEqual([
      true,
      "かき",
    ]);
  });

  it("入力欄からフォーカスが外れると、未確定の文字を確定して書きかけに入れる", async () => {
    const { controller, view, press, typeKeys } = await mount();
    await press("j", { ctrlKey: true });
    await typeKeys("ka");
    act(() => {
      fireEvent.focusOut(view.contentDOM);
    });
    expect([view.state.doc.toString(), controller.promptText()]).toEqual(["か", "か"]);
  });

  it("未確定の文字があるまま入力欄が閉じられると、確定した文を書きかけとして渡す", async () => {
    const close = vi.fn();
    const { controller, press, typeKeys } = await mount({ extra: { close } });
    await press("j", { ctrlKey: true });
    await typeKeys("ka");
    act(() => controller.closePrompt(controller.promptText()));
    expect(close.mock.calls).toEqual([["か"]]);
  });
});

it("（US-027）送信を Ctrl+s に替えても Insert は変換と改行、Normal は新しいキーだけで 1 回送る", async () => {
  const { press, typeKeys, submit, view } = await mount({
    keymap: {
      load: async () => ({
        version: 1,
        leader: ",",
        entries: [
          { context: "prompt", keys: "<CR>", to: null },
          { context: "prompt", keys: "<C-s>", to: { action: "prompt.submit" } },
        ],
      }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  await press("j", { ctrlKey: true });
  await typeKeys("nihongo");
  await press(" ");
  await press("Enter");
  await press("Enter");
  expect(view.state.doc.toString()).toBe("日本語\n");
  await press("s", { ctrlKey: true });
  await press("Escape");
  expect(
    screen.getByText("Ctrl+s 送る　Ctrl+Enter 送る　Esc 閉じる (書きかけは残る)", {
      normalizer: (value) => value,
    }),
  ).toBeVisible();
  await press("Enter");
  expect(submit.mock.calls).toEqual([]);
  await press("s", { ctrlKey: true });
  expect(submit.mock.calls).toEqual([["日本語\n"]]);
});

it("日本語入力が Ctrl+Enter を確定に使う間だけ、すぐ送れる別のキーを案内する", async () => {
  const { press, interrupt } = await mount({
    keymap: {
      load: async () => ({
        version: 1,
        entries: [{ context: "prompt-ime", keys: "<C-CR>", to: { action: "prompt.ime.commit" } }],
      }),
      save: vi.fn(),
      subscribe: () => () => {},
    },
  });
  const hint = () => screen.getByText(/^Esc Normal へ/).textContent;
  await press("j", { ctrlKey: true });
  expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
  await press("a");
  expect(hint()).toBe("Esc Normal へ　Alt+Enter 送る　Ctrl+j 日本語入力を止める");
  await press("Enter", { ctrlKey: true });
  expect(hint()).toBe("Esc Normal へ　Ctrl+Enter 送る　Ctrl+j 日本語入力を止める");
  expect(interrupt.mock.calls).toEqual([]);
});
