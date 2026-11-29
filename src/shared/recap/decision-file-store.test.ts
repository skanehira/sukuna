import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { err } from "neverthrow";
import { createDecisionFileStore } from "./decision-file-store";
import { parseDecisionFile, replaceDecisionItems } from "./decision-file";

describe("決まったことのファイルの保存", () => {
  let root: string;
  let data: string;
  let project: string;
  let file: string;
  let target: { conversationId: string; projectPath: string };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sukuna-decisions-"));
    data = join(root, "data");
    project = join(root, "project");
    mkdirSync(data);
    mkdirSync(project);
    file = join(data, "decisions/c.md");
    target = { conversationId: "c", projectPath: project };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const createStore = (options: Partial<Parameters<typeof createDecisionFileStore>[0]> = {}) =>
    createDecisionFileStore({ directory: data, exists: () => true, ...options });
  const item = {
    id: "D1",
    kind: "decision" as const,
    text: "決めたこと",
    reason: null,
    seq: 4,
    changedTo: null,
  };
  it("最初の項目を足すときに、データのディレクトリへ権限 0700 のディレクトリと会話の題名と番号のファイルを作る", () => {
    const store = createStore();
    const saved = store.update(target, "予約 API", (content) =>
      replaceDecisionItems(content, [item]),
    );
    const content =
      '<!-- sukuna-decisions:v2 -->\n# 決まったこと: 予約 API\n\n- 種別: 決定台帳\n- 会話: c\n\n- [決定] D1: "決めたこと" <!-- seq=4 -->\n';
    expect(saved._unsafeUnwrap()).toEqual({
      path: file,
      exists: true,
      hash: createHash("sha256").update(content).digest("hex"),
      content,
      items: [item],
      legacy: false,
    });
    expect(readFileSync(file, "utf8")).toBe(content);
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(readdirSync(project)).toEqual([]);
  });
  const token = "550e8400-e29b-41d4-a716-446655440000";
  const updatedRecap = { endSeq: 6, token: "550e8400-e29b-41d4-a716-446655440001" };
  const updatedHeader = "<!-- sukuna-decisions:v3 recap=6:550e8400-e29b-41d4-a716-446655440001 -->";
  const nextItem = { ...item, id: "D2", text: "新しい方針", seq: 5 };
  it.each([
    ["seq が 0", `<!-- sukuna-decisions:v3 recap=0:${token} -->`],
    ["seq が 0 で始まる", `<!-- sukuna-decisions:v3 recap=03:${token} -->`],
    ["seq が安全な整数の範囲外", `<!-- sukuna-decisions:v3 recap=9007199254740992:${token} -->`],
    [
      "UUID に大文字がある",
      "<!-- sukuna-decisions:v3 recap=3:550E8400-e29b-41d4-a716-446655440000 -->",
    ],
    ["UUID v5", "<!-- sukuna-decisions:v3 recap=3:550e8400-e29b-51d4-a716-446655440000 -->"],
    [
      "UUID の variant が異なる",
      "<!-- sukuna-decisions:v3 recap=3:550e8400-e29b-41d4-7716-446655440000 -->",
    ],
    ["行末に空白がある", `<!-- sukuna-decisions:v3 recap=3:${token} --> `],
  ])("先頭の印が %s なら、手書き行を残して決定を追加する", (_scenario, handwritten) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, handwritten + "\n- [決定] D1: 決めたこと <!-- seq=4 -->\n");
    const store = createStore();

    expect(store.read(target, { copy: true })._unsafeUnwrap().items).toEqual([item]);
    store
      .update(target, "予約 API", (content) =>
        replaceDecisionItems(content, [...parseDecisionFile(content), nextItem], updatedRecap),
      )
      ._unsafeUnwrap();

    expect(readFileSync(file, "utf8")).toBe(
      [
        updatedHeader,
        handwritten,
        '- [決定] D1: "決めたこと" <!-- seq=4 -->',
        '- [決定] D2: "新しい方針" <!-- seq=5 -->',
        "",
      ].join("\n"),
    );
    expect(store.read(target, { copy: true })._unsafeUnwrap().items).toEqual([item, nextItem]);
  });
  it("正規の先頭行は画面の保存で保ち、次の番の反映で置き換える", () => {
    mkdirSync(dirname(file), { recursive: true });
    const original = `<!-- sukuna-decisions:v3 recap=9007199254740991:${token} -->`;
    writeFileSync(file, original + '\n- [決定] D1: "決めたこと" <!-- seq=4 -->\n');
    const store = createStore();
    const before = store.read(target, { copy: true })._unsafeUnwrap();
    const edited = { ...item, text: "手で直した方針" };
    expect(before.items).toEqual([item]);

    store
      .update(target, "予約 API", (content) => replaceDecisionItems(content, [edited]), before.hash)
      ._unsafeUnwrap();
    expect(readFileSync(file, "utf8")).toBe(
      original + '\n- [決定] D1: "手で直した方針" <!-- seq=4 -->\n',
    );

    store
      .update(target, "予約 API", (content) =>
        replaceDecisionItems(content, [...parseDecisionFile(content), nextItem], updatedRecap),
      )
      ._unsafeUnwrap();
    expect(readFileSync(file, "utf8")).toBe(
      [
        updatedHeader,
        '- [決定] D1: "手で直した方針" <!-- seq=4 -->',
        '- [決定] D2: "新しい方針" <!-- seq=5 -->',
        "",
      ].join("\n"),
    );
    expect(store.read(target, { copy: true })._unsafeUnwrap().items).toEqual([edited, nextItem]);
  });
  function racingStore(changes: number) {
    let writes = 0;
    return {
      store: createStore({
        io: {
          read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
          write: (path, content) => {
            writeFileSync(path, content, { flag: "wx" });
            writes += 1;
            if (writes <= changes) writeFileSync(file, `手書き ${writes}\n`);
          },
          rename: renameSync,
          remove: (path) => rmSync(path, { force: true }),
          temporary: (path) => `${path}.tmp`,
        },
      }),
      writes: () => writes,
    };
  }
  it("比較する直前に変わると読み直して当て直し、3 回目に保存できる", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "元の文\n");
    const { store, writes } = racingStore(2);
    const saved = store.update(target, "予約 API", (content) =>
      replaceDecisionItems(content, [item]),
    );
    expect(saved._unsafeUnwrap().items).toEqual([item]);
    expect(readFileSync(file, "utf8")).toBe(
      '<!-- sukuna-decisions:v2 -->\n手書き 2\n- [決定] D1: "決めたこと" <!-- seq=4 -->\n',
    );
    expect(writes()).toBe(3);
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
  });
  it("置換前の記録中に外部編集があれば、その記録を取り消して最新の内容に当て直す", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "最初の手書き行\n");
    const store = createStore();
    let preparations = 0;
    let cancellations = 0;
    const saved = store.update(target, "予約 API", (content) => ({
      content: replaceDecisionItems(content, [item]),
      prepare: () => {
        preparations += 1;
        if (preparations === 1) writeFileSync(file, "外部の修正\n");
      },
      cancel: () => {
        cancellations += 1;
      },
    }));
    expect(saved._unsafeUnwrap().items).toEqual([item]);
    expect(readFileSync(file, "utf8")).toContain("外部の修正\n");
    expect({ preparations, cancellations }).toEqual({ preparations: 2, cancellations: 1 });
  });
  it("3 回続けて変わると外部変更を残したまま競合で止め、一時ファイルを消す", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "元の文\n");
    const { store, writes } = racingStore(3);
    const saved = store.update(target, "予約 API", (content) =>
      replaceDecisionItems(content, [item]),
    );
    expect(saved._unsafeUnwrapErr()).toEqual({
      code: "conflict",
      message: "決まったことのファイルの変更が続いています。読み直して、もう一度保存してください。",
    });
    expect(readFileSync(file, "utf8")).toBe("手書き 3\n");
    expect(writes()).toBe(3);
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
  });
  it("baseHash がある編集は途中の外部変更にも競合を返す", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "元の文\n");
    const { store, writes } = racingStore(1);
    const original = store.read(target, { copy: true })._unsafeUnwrap();
    const saved = store.update(
      target,
      "予約 API",
      (content) => replaceDecisionItems(content, [item]),
      original.hash,
    );
    expect(saved._unsafeUnwrapErr()).toEqual({
      code: "conflict",
      message: "決まったことのファイルが変わりました。読み直して、もう一度保存してください。",
    });
    expect(readFileSync(file, "utf8")).toBe("手書き 1\n");
    expect(writes()).toBe(1);
  });
  it("一時ファイルの置換に失敗しても元のファイルと手書き行を残す", () => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "元の文\n");
    const store = createStore({
      io: {
        read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
        write: (path, content) => writeFileSync(path, content),
        rename: () => {
          throw new Error("read only");
        },
        remove: (path) => rmSync(path, { force: true }),
        temporary: (path) => `${path}.tmp`,
      },
    });
    expect(
      store
        .update(target, "予約 API", (content) => replaceDecisionItems(content, [item]))
        ._unsafeUnwrapErr(),
    ).toEqual({
      code: "internal",
      message: `決まったことのファイルを保存できませんでした (${file})。パスとアクセス権を確認してください。`,
    });
    expect(readFileSync(file, "utf8")).toBe("元の文\n");
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
    expect(
      createStore()
        .update(target, "予約 API", (content) => replaceDecisionItems(content, [item]))
        ._unsafeUnwrap().items,
    ).toEqual([item]);
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
  });
  it("項目を足して直しても理由に含む区切りの文は保たれる", () => {
    const store = createStore();
    const decision = { ...item, reason: "理由 — 補足" };
    const saved = store.update(target, "予約 API", (content) =>
      replaceDecisionItems(content, [decision]),
    );
    expect(parseDecisionFile(saved._unsafeUnwrap().content)).toEqual([decision]);
  });
  it.each(["file", "parent", "data"])(
    "%s のアクセス拒否は不存在にせず内部エラーにする",
    (denied) => {
      const store = createStore();
      expect(store.read(target, { copy: false })._unsafeUnwrap()).toEqual({
        path: file,
        exists: false,
        hash: null,
        content: "",
        items: [],
        legacy: false,
      });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "手書き\n");
      const path = denied === "file" ? file : denied === "parent" ? dirname(file) : data;
      const mode = statSync(path).mode;
      try {
        chmodSync(path, 0);
        expect(store.read(target, { copy: false })._unsafeUnwrapErr()).toEqual({
          code: "internal",
          message: `決まったことのファイルを読めませんでした (${file})。パスとアクセス権を確認してください。`,
        });
      } finally {
        chmodSync(path, mode);
      }
      expect(store.read(target, { copy: false })._unsafeUnwrap().content).toBe("手書き\n");
    },
  );
  it("途中のパスが通常ファイルなら不存在にせず内部エラーにする", () => {
    writeFileSync(join(data, "decisions"), "ディレクトリではない");
    expect(createStore().read(target, { copy: false })._unsafeUnwrapErr()).toEqual({
      code: "internal",
      message: `決まったことのファイルを読めませんでした (${file})。パスとアクセス権を確認してください。`,
    });
  });
});

describe("以前の置き場所からの写し", () => {
  let root: string;
  let data: string;
  let project: string;
  let file: string;
  let legacyFile: string;
  let target: { conversationId: string; projectPath: string };
  const legacyContent =
    '<!-- sukuna-decisions:v3 recap=4:550e8400-e29b-41d4-a716-446655440000 -->\n# 決まったこと: 予約 API\n\n- [決定] D1: "以前の決定" <!-- seq=4 -->\n';
  const legacyItem = {
    id: "D1",
    kind: "decision" as const,
    text: "以前の決定",
    reason: null,
    seq: 4,
    changedTo: null,
  };
  const hash = (content: string) => createHash("sha256").update(content).digest("hex");
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "sukuna-decisions-legacy-"));
    data = join(root, "data");
    project = join(root, "project");
    mkdirSync(data);
    file = join(data, "decisions/c.md");
    legacyFile = join(project, "docs/decisions/c.md");
    mkdirSync(dirname(legacyFile), { recursive: true });
    writeFileSync(legacyFile, legacyContent);
    target = { conversationId: "c", projectPath: project };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const createStore = (options: Partial<Parameters<typeof createDecisionFileStore>[0]> = {}) =>
    createDecisionFileStore({ directory: data, exists: () => true, ...options });
  const legacySnapshot = {
    path: "",
    exists: true,
    hash: hash(legacyContent),
    content: legacyContent,
    items: [legacyItem],
    legacy: true,
  };
  const timedOut = {
    run: () =>
      err({
        code: "conflict" as const,
        message:
          "決まったことのファイルを別のプロセスが保存しています。少し待ってから、もう一度保存してください。",
      }),
  };

  it("画面の読み出しは写さずに、以前のファイルを legacy 付きで返す", () => {
    expect(createStore().read(target, { copy: false })._unsafeUnwrap()).toEqual({
      ...legacySnapshot,
      path: legacyFile,
    });
    expect(readdirSync(data)).toEqual([]);
  });
  it("ランナーの読み出しは、同じ中身をデータのディレクトリへ写して返し、以前のファイルを残す", () => {
    expect(createStore().read(target, { copy: true })._unsafeUnwrap()).toEqual({
      ...legacySnapshot,
      path: file,
      legacy: false,
    });
    expect(readFileSync(file, "utf8")).toBe(legacyContent);
    expect(readdirSync(dirname(file))).toEqual(["c.md"]);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyContent);
  });
  it("画面の修正は、以前のファイルの hash を基準に、写したファイルへ当てて以前のファイルを残す", () => {
    const store = createStore();
    const before = store.read(target, { copy: false })._unsafeUnwrap();
    const edited = { ...legacyItem, text: "直した決定" };
    const saved = store.update(
      target,
      "予約 API",
      (content) => replaceDecisionItems(content, [edited]),
      before.hash,
    );
    const expected = legacyContent.replace('"以前の決定"', '"直した決定"');
    expect(saved._unsafeUnwrap()).toEqual({
      path: file,
      exists: true,
      hash: hash(expected),
      content: expected,
      items: [edited],
      legacy: false,
    });
    expect(readFileSync(file, "utf8")).toBe(expected);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyContent);
  });
  it("データのディレクトリにファイルがあれば、以前の置き場所を見ず写し直さない", () => {
    mkdirSync(dirname(file));
    writeFileSync(file, "新しい置き場所の文\n");
    const store = createStore();
    expect(store.read(target, { copy: false })._unsafeUnwrap()).toEqual({
      path: file,
      exists: true,
      hash: hash("新しい置き場所の文\n"),
      content: "新しい置き場所の文\n",
      items: [],
      legacy: false,
    });
    expect(store.copyLegacy(target)._unsafeUnwrap()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("新しい置き場所の文\n");
  });
  it("起動時の写しは、以前の置き場所にしかないファイルを写し、2 回目は写さない", () => {
    const store = createStore();
    expect(store.copyLegacy(target)._unsafeUnwrap()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(legacyContent);
    expect(store.copyLegacy(target)._unsafeUnwrap()).toBe(false);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyContent);
  });
  it.each(["read", "update"] as const)(
    "排他を待つ間に別のプロセスが写して書き足していれば、%s はそのファイルを上書きしない",
    (operation) => {
      const written = '<!-- sukuna-decisions:v2 -->\n- [決定] D1: "別のプロセスが書いた決定"\n';
      const store = createStore({
        lock: {
          run: (_root, _path, run) => {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, written);
            return run();
          },
        },
      });
      const result =
        operation === "read"
          ? store.read(target, { copy: true })
          : store.update(target, "予約 API", (content) => content);
      expect(result._unsafeUnwrap()).toEqual({
        path: file,
        exists: true,
        hash: hash(written),
        content: written,
        items: [{ ...legacyItem, text: "別のプロセスが書いた決定", seq: null }],
        legacy: false,
      });
      expect(readFileSync(file, "utf8")).toBe(written);
    },
  );
  it("排他を取れなければ、会話のファイルを消さずに失敗を返す", () => {
    mkdirSync(dirname(file));
    writeFileSync(file, "新しい置き場所の文\n");
    expect(createStore({ lock: timedOut }).remove("c")._unsafeUnwrapErr()).toEqual(
      timedOut.run().error,
    );
    expect(readFileSync(file, "utf8")).toBe("新しい置き場所の文\n");
  });
  it("排他を取れずに写せないとき、読み出しは以前のファイルを返す", () => {
    expect(createStore({ lock: timedOut }).read(target, { copy: true })._unsafeUnwrap()).toEqual({
      ...legacySnapshot,
      path: legacyFile,
    });
    expect(readdirSync(data)).toEqual([]);
  });
  it("排他を取れずに写せないとき、書き込みは内部エラーで失敗する", () => {
    expect(
      createStore({ lock: timedOut })
        .update(target, "予約 API", (content) => replaceDecisionItems(content, []))
        ._unsafeUnwrapErr(),
    ).toEqual({
      code: "internal",
      message: `以前の置き場所の決まったことのファイル (${legacyFile}) を新しい置き場所へ写せませんでした。少し待ってから、もう一度操作してください。`,
    });
    expect(readdirSync(data)).toEqual([]);
  });
  it("写しの置き換えに失敗すると、書き込みは失敗にして一時ファイルを残さない", () => {
    const store = createStore({
      io: {
        read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
        write: (path, content) => {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, content);
        },
        rename: () => {
          throw new Error("read only");
        },
        remove: (path) => rmSync(path, { force: true }),
        temporary: (path) => `${path}.tmp`,
      },
    });
    expect(
      store
        .update(target, "予約 API", (content) => replaceDecisionItems(content, []))
        ._unsafeUnwrapErr(),
    ).toEqual({
      code: "internal",
      message: `以前の置き場所の決まったことのファイル (${legacyFile}) を新しい置き場所へ写せませんでした。少し待ってから、もう一度操作してください。`,
    });
    expect(readdirSync(dirname(file))).toEqual([]);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyContent);
  });
  it("会話が削除されていれば、写しも書き込みもせず、読み出しは以前のファイルを返す", () => {
    const store = createStore({ exists: () => false });
    expect(store.read(target, { copy: true })._unsafeUnwrap()).toEqual({
      ...legacySnapshot,
      path: legacyFile,
    });
    expect(store.copyLegacy(target)._unsafeUnwrap()).toBe(false);
    expect(
      store
        .update(target, "予約 API", (content) =>
          replaceDecisionItems(content, [
            ...parseDecisionFile(content),
            { ...legacyItem, id: "D2" },
          ]),
        )
        ._unsafeUnwrapErr(),
    ).toEqual({ code: "not_found", message: "会話が見つかりません。会話を開き直してください。" });
    expect(readdirSync(data)).toEqual([]);
  });
  it("プロジェクトのディレクトリが無ければ、以前の置き場所を見ない", () => {
    const missing = { conversationId: "c", projectPath: join(root, "missing") };
    const store = createStore();
    expect(store.read(missing, { copy: true })._unsafeUnwrap()).toEqual({
      path: file,
      exists: false,
      hash: null,
      content: "",
      items: [],
      legacy: false,
    });
    expect(store.copyLegacy(missing)._unsafeUnwrap()).toBe(false);
  });
  it("プロジェクトの docs が通常ファイルなら、以前のファイルは無いものとして読み書きする", () => {
    const other = join(root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "docs"), "ディレクトリではない");
    const otherTarget = { conversationId: "c", projectPath: other };
    const store = createStore();
    expect(store.read(otherTarget, { copy: false })._unsafeUnwrap()).toEqual({
      path: file,
      exists: false,
      hash: null,
      content: "",
      items: [],
      legacy: false,
    });
    expect(store.copyLegacy(otherTarget)._unsafeUnwrap()).toBe(false);
    const saved = store.update(otherTarget, "予約 API", (content) =>
      replaceDecisionItems(content, [legacyItem]),
    );
    const content =
      '<!-- sukuna-decisions:v2 -->\n# 決まったこと: 予約 API\n\n- 種別: 決定台帳\n- 会話: c\n\n- [決定] D1: "以前の決定" <!-- seq=4 -->\n';
    expect(saved._unsafeUnwrap()).toEqual({
      path: file,
      exists: true,
      hash: hash(content),
      content,
      items: [legacyItem],
      legacy: false,
    });
    expect(readFileSync(file, "utf8")).toBe(content);
  });
  it("以前のファイルのアクセス拒否は無いものにせず、書き込みを内部エラーで失敗させる", () => {
    const mode = statSync(legacyFile).mode;
    try {
      chmodSync(legacyFile, 0);
      expect(
        createStore()
          .update(target, "予約 API", (content) => replaceDecisionItems(content, [legacyItem]))
          ._unsafeUnwrapErr(),
      ).toEqual({
        code: "internal",
        message: `決まったことのファイルを読めませんでした (${legacyFile})。パスとアクセス権を確認してください。`,
      });
    } finally {
      chmodSync(legacyFile, mode);
    }
    expect(readdirSync(data)).toEqual([]);
  });
});
