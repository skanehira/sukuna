import { useState } from "react";
import { ItemWindow } from "../../items/ItemWindow";
import { Frame } from "../../buffer/Frame";
import type { RecapSession, RecapView } from "../../lib/recap/session";
const titles: Record<RecapView, string> = {
  recent: "直近",
  toc: "目次",
  decisions: "決まったこと",
  "recap-search": "検索結果",
};
function RecapWindow({ recap, view }: { recap: RecapSession; view: RecapView }) {
  const [opened] = useState(() => recap.lines(view));
  return (
    <Frame title={titles[view]} side="right">
      <ItemWindow
        side="right"
        viewName={view}
        lines={opened}
        onReady={(handle) => recap.bindRight(view, handle)}
      />
    </Frame>
  );
}
export function RecapPanel({ recap, view }: { recap: RecapSession; view: string }) {
  if (!(view in titles)) return null;
  return <RecapWindow recap={recap} view={view as RecapView} />;
}
