import { expect, it, vi } from "vite-plus/test";
import type { ReadBody } from "./read-tracking";
import { ShownRead } from "./shown-read";

function shownRead(visible = true) {
  const sent: ReadBody[] = [];
  const timers = new Set<() => void>();
  let tabVisible = visible;
  const read = new ShownRead(
    vi.fn(async (body: ReadBody) => {
      sent.push(body);
    }),
    (fn) => {
      timers.add(fn);
      return () => timers.delete(fn);
    },
    () => tabVisible,
  );
  const runTimers = () => {
    [...timers].forEach((fn) => {
      timers.delete(fn);
      fn();
    });
  };
  const setVisible = (value: boolean) => {
    tabVisible = value;
    read.visibility(value);
  };
  return { read, sent, runTimers, setVisible };
}

it("表示する前に届いた記録では、既読を送らない", () => {
  const { read, sent, runTimers } = shownRead();

  read.received(3);
  runTimers();

  expect(sent).toEqual([]);
});

it("タブが隠れたまま表示して外すと、あとでタブが見えても既読を送らない", () => {
  const { read, sent, runTimers, setVisible } = shownRead(false);

  const hide = read.show(2);
  hide();
  setVisible(true);
  runTimers();

  expect(sent).toEqual([]);
});
