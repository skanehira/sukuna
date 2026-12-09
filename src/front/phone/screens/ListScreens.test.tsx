import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, expect, it } from "vite-plus/test";
import { InboxApiError } from "../../lib/inbox-store";
import { board, card, inboxFixture } from "../../lib/inbox.test-support";
import { createMemoryNavigation } from "../phone.test-support";
import { InboxScreen, ProjectScreen, SearchScreen } from "./ListScreens";

afterEach(() => cleanup());

async function mountInbox(fixture: ReturnType<typeof inboxFixture>) {
  const navigation = createMemoryNavigation("/");
  await act(async () => {
    render(<InboxScreen inbox={fixture.store} navigation={navigation} />);
  });
  return navigation;
}

it("（US-028）スマホで一覧を開くと、判断待ち・指示待ち・作業中のセクションに分けて行が並び、空のセクションにはないことが出る", async () => {
  await mountInbox(
    inboxFixture(
      board({
        urgent: [
          card({
            id: "c2",
            key: "conversation:c2",
            title: "会話: 指示を待つ",
            sign: "instruction",
            section: "instruction",
            reason: "turn_ended",
            status: "終わりました",
            unread: false,
          }),
          card({ id: "c1", key: "conversation:c1", title: "会話: 期限を決める" }),
        ],
        reply: [
          card({ id: "c3", key: "conversation:c3", section: null, reason: null, sign: "waiting" }),
        ],
      }),
    ),
  );

  expect(
    screen.getAllByRole("region").map((section) => ({
      name: section.getAttribute("aria-label"),
      rows: within(section)
        .queryAllByRole("link")
        .map((row) => row.textContent),
      empty: within(section).queryByRole("note")?.textContent ?? null,
    })),
  ).toEqual([
    { name: "判断待ち", rows: ["●会話: 期限を決める1分前質問 1 件: 期限は?shop-api"], empty: null },
    { name: "指示待ち", rows: ["会話: 指示を待つ1分前終わりましたshop-api"], empty: null },
    { name: "作業中", rows: [], empty: "作業中はありません" },
  ]);
});

it("（US-028）スマホで判断待ちの会話の行を押すと、その会話を未読の先頭から開く URL へ移る", async () => {
  const navigation = await mountInbox(inboxFixture());

  fireEvent.click(screen.getByRole("link", { name: /期限は\?/ }));

  expect(navigation.current()).toBe("/conversations/c");
});

it("（US-028）スマホの一覧で、実装中の行にタスクの木があると、行の文の前に進捗の割合と木を足してからの経過を付け、反応しない裏の作業だけが残る issue の行には付けずに状況の文を wait の色で出す", async () => {
  const implementing = (id: string, patch: Parameters<typeof card>[0]) =>
    card({
      id,
      key: `issue:${id}`,
      kind: "issue",
      title: `#${id}`,
      sign: "working",
      section: "working",
      reason: "working",
      status: "",
      unread: false,
      activity: {
        stage: "implement",
        stageLabel: "実装",
        stageStartedAt: 0,
        lastAction: "Bash(npm test)",
        lastActionAt: 0,
      },
      issue: { number: 1, state: "implementing", stopReason: null },
      ...patch,
    });
  const tree = { progress: 53.846, tree: { task: "レビューと修正", startedAt: 0 } };
  await mountInbox(
    inboxFixture(
      board({
        implementing: [
          implementing("i1", { ...tree, threadAnswers: 1 }),
          implementing("i2", {}),
          implementing("i3", {
            ...tree,
            reason: "background_waiting",
            status: "裏の作業が反応しません: サブエージェント 1 体",
            waitingAlive: false,
          }),
        ],
      }),
    ),
  );

  const working = within(screen.getByRole("region", { name: "作業中" }));
  expect({
    rows: working.getAllByRole("link").map((row) => row.textContent),
    unresponsiveWait: working
      .getByText("裏の作業が反応しません: サブエージェント 1 体", { exact: true })
      .classList.contains("text-wait"),
  }).toEqual({
    rows: [
      "#i31分前裏の作業が反応しません: サブエージェント 1 体shop-api",
      "#i21分前実装 2分shop-api",
      "#i11分前スレッドの回答 1 件 · 53.85% · 2分 · レビューと修正shop-api",
    ],
    unresponsiveWait: true,
  });
});

async function mountProject(fixture: ReturnType<typeof inboxFixture>) {
  await act(async () => {
    render(
      <ProjectScreen
        inbox={fixture.store}
        id="p"
        navigation={createMemoryNavigation("/projects/p")}
      />,
    );
  });
}

it("プロジェクトの画面は、セクションのほかに行のある工程の見出しだけを出す", async () => {
  await mountProject(
    inboxFixture(
      board({
        implementing: [
          card({ id: "i1", key: "issue:i1", kind: "issue", section: "working", sign: "working" }),
        ],
        waiting: [
          card({ id: "i2", key: "issue:i2", kind: "issue", section: null, sign: "waiting" }),
        ],
      }),
    ),
  );

  expect(
    screen.getAllByRole("region").map((section) => section.getAttribute("aria-label")),
  ).toEqual(["判断待ち", "指示待ち", "作業中", "実装待ち"]);
});

it("見つからないプロジェクトの画面は、「開いた対象が見つかりません。一覧から選び直してください」を出す", async () => {
  const fixture = inboxFixture();
  fixture.api.inbox.mockRejectedValue(
    new InboxApiError("not_found", "プロジェクトが見つかりません。読み直してください。", 404),
  );

  await mountProject(fixture);

  expect(screen.getByText(/見つかりません/).textContent).toBe(
    "開いた対象が見つかりません。一覧から選び直してください",
  );
});

it("検索の結果のスレッドの行を押すと、元の会話の URL にスレッドを付けて開く", async () => {
  const navigation = createMemoryNavigation("/search?q=t");
  await act(async () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <SearchScreen
          query="t"
          search={async () => ({
            results: [
              {
                type: "conversation",
                projectId: "p",
                kind: "thread",
                parentId: "c1",
                id: "t1",
                title: "スレッド: 期限",
                runState: "idle",
                closedAt: null,
                lastActivityAt: 60000,
              },
            ],
          })}
          inbox={inboxFixture().store}
          navigation={navigation}
          now={() => 120000}
        />
      </SWRConfig>,
    );
  });

  fireEvent.click(await screen.findByRole("link", { name: /スレッド: 期限/ }));

  expect(navigation.current()).toBe("/conversations/c1?thread=t1");
});
