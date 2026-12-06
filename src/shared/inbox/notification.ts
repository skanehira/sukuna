import { z } from "zod";

export const NOTIFICATION_LIST_LIMIT = 100;

export const notificationItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["decision", "instruction", "alert"]),
  level: z.enum(["info", "error"]),
  title: z.string(),
  body: z.string(),
  url: z.string().nullable(),
  created_at: z.string(),
});
export type NotificationItem = z.infer<typeof notificationItemSchema>;

export const notificationsResponseSchema = z.object({
  notifications: z.array(notificationItemSchema),
});
export type NotificationsResponse = z.infer<typeof notificationsResponseSchema>;

export const dismissNotificationsRequestSchema = z.object({
  ids: z.array(z.string()).min(1).max(NOTIFICATION_LIST_LIMIT),
});
export const dismissNotificationsResponseSchema = z.object({ dismissed: z.array(z.string()) });

export function notificationKind(reason: string): NotificationItem["kind"] {
  if (reason.startsWith("alert_")) return "alert";
  return reason === "turn_ended" ? "instruction" : "decision";
}

export function notificationLevel(reason: string): NotificationItem["level"] {
  return reason === "alert_error" ? "error" : "info";
}
