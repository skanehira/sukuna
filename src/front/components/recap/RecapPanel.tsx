import { useState } from "react";
import { ItemWindow } from "../../items/ItemWindow";
import { Frame } from "../../buffer/Frame";
import type { RecapSession } from "../../lib/recap/session";
export function RecapPanel({ recap }: { recap: RecapSession }) {
  const [opened] = useState(() => recap.lines());
  const [imageBase] = useState(() => ({ conversation: recap.conversation.id }));
  return (
    <Frame title="直近" side="right">
      <ItemWindow
        side="right"
        viewName="recent"
        lines={opened}
        imageBase={imageBase}
        onReady={(handle) => recap.bindRight(handle)}
      />
    </Frame>
  );
}
