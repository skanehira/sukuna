import { Buffer, type BufferProps } from "../../buffer/Buffer";
import { ItemWindow } from "../../items/ItemWindow";
import { useBufferLines } from "./use-lifecycle";

type LifecycleBufferProps = Omit<BufferProps, "onReady">;

function LifecycleCodeBuffer(props: LifecycleBufferProps) {
  const ready = useBufferLines(props.lines);
  return <Buffer {...props} onReady={ready} />;
}

export function LifecycleBuffer({
  temporary,
  buffer = false,
  display,
  ...props
}: LifecycleBufferProps & { buffer?: boolean }) {
  const key = temporary ? "temporary" : "content";
  return buffer ? (
    <LifecycleCodeBuffer key={key} {...props} display={display} temporary={temporary} />
  ) : (
    <ItemWindow key={key} {...props} temporary={temporary} onReady={() => {}} />
  );
}
