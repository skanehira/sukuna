import type { ServerMessage } from "../../shared/ws";
import { Realtime, type RealtimeSocket } from "./realtime";

export type TopicReceiver = (message?: ServerMessage) => void;
export type RealtimeRoutingOptions = {
  connect: () => RealtimeSocket;
  verifyConnection?: (signal: AbortSignal) => Promise<boolean>;
  schedule: (callback: () => void, ms: number) => () => void;
  message?: (message: ServerMessage) => void;
  reload?: (topic: string) => void;
  unavailable?: (unavailable: boolean) => void;
  receivedThrough?: (topic: string) => number | undefined;
};
export type RealtimeRouting = ReturnType<typeof createRealtimeRouting>;

export function createRealtimeRouting(options: RealtimeRoutingOptions) {
  const receivers = new Map<string, Set<TopicReceiver>>();
  const shown = new Map<string, number>();
  const listeners = new Set<() => void>();
  let connected = true;
  const reload = (topic: string) => {
    receivers.get(topic)?.forEach((receive) => receive());
    options.reload?.(topic);
  };
  const realtime = new Realtime({
    connect: options.connect,
    verifyConnection: options.verifyConnection,
    setTimeout: options.schedule,
    unavailable: (value) => {
      connected = !value;
      options.unavailable?.(value);
      listeners.forEach((listener) => listener());
    },
    reload,
    gap: reload,
    message: (message) => {
      options.message?.(message);
      if (message.type !== "resync")
        receivers.get(message.topic)?.forEach((receive) => receive(message));
    },
  });
  return {
    realtime,
    connected: () => connected,
    connection: {
      snapshot: () => connected,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    subscribe(this: void, topic: string, receive: TopicReceiver, from?: number): () => void {
      const topicReceivers = receivers.get(topic) ?? new Set();
      topicReceivers.add(receive);
      receivers.set(topic, topicReceivers);
      const after = topic.startsWith("conversation:")
        ? options.receivedThrough?.(topic)
        : undefined;
      const unsubscribe = realtime.subscribe(topic, from ?? after);
      return () => {
        topicReceivers.delete(receive);
        if (topicReceivers.size === 0) receivers.delete(topic);
        unsubscribe();
      };
    },
    show(this: void, topic: string): () => void {
      const count = shown.get(topic) ?? 0;
      shown.set(topic, count + 1);
      if (count === 0) realtime.shown([...shown.keys()]);
      return () => {
        const remaining = shown.get(topic) ?? 0;
        if (remaining > 1) {
          shown.set(topic, remaining - 1);
        } else {
          shown.delete(topic);
          realtime.shown([...shown.keys()]);
        }
      };
    },
    visibility: (visible: boolean) => realtime.visibility(visible),
    start: () => realtime.start(),
    stop: () => realtime.stop(),
  };
}
