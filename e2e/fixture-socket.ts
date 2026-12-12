import type { WebSocketRoute } from "@playwright/test";
import type { ClientMessage, ServerMessage } from "../src/shared/ws";

export function forwardInboxSubscription(socket: WebSocketRoute) {
  const server = socket.connectToServer();
  socket.onMessage((data) => {
    const request: ClientMessage = JSON.parse(data.toString());
    if (request.op === "subscribe" && request.topic === "inbox" && request.ack) server.send(data);
  });
  server.onMessage((data) => {
    const message: ServerMessage = JSON.parse(data.toString());
    if (message.type === "subscribed") socket.send(data);
  });
}
