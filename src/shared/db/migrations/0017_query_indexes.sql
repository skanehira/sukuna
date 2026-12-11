CREATE INDEX `conversation_events_conversation_id_type_tool_use_id_seq_index` ON `conversation_events` (`conversation_id`,`type`,json_extract(payload, '$.tool_use_id'),`seq`) WHERE ("conversation_events"."type" = 'tool_use' OR "conversation_events"."type" = 'tool_result') AND json_valid("conversation_events"."payload");--> statement-breakpoint
CREATE INDEX `issue_dependencies_depends_on_id_issue_id_index` ON `issue_dependencies` (`depends_on_id`,`issue_id`);--> statement-breakpoint
CREATE INDEX `issues_parent_id_index` ON `issues` (`parent_id`) WHERE "issues"."parent_id" is not null;--> statement-breakpoint
CREATE INDEX `issues_created_conversation_id_index` ON `issues` (`created_conversation_id`) WHERE "issues"."created_conversation_id" is not null;--> statement-breakpoint
CREATE INDEX `notifications_target_kind_target_id_created_at_index` ON `notifications` (`target_kind`,`target_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `notifications_undismissed_created_at_id_index` ON `notifications` (`created_at`,`id`) WHERE "notifications"."dismissed_at" is null;--> statement-breakpoint
CREATE INDEX `questions_conversation_id_seq_index` ON `questions` (`conversation_id`,`seq`);--> statement-breakpoint
CREATE INDEX `queued_instructions_conversation_id_position_index` ON `queued_instructions` (`conversation_id`,`position`);--> statement-breakpoint
CREATE INDEX `worktrees_project_id_path_index` ON `worktrees` (`project_id`,`path`);
