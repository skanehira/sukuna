CREATE TABLE `cli_session_imports` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`provider` text NOT NULL,
	`source_session_id` text NOT NULL,
	`fork_session_id` text,
	`conversation_id` text,
	`state` text NOT NULL,
	`fork_workspace` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cli_session_imports_active` ON `cli_session_imports` (`project_id`,`provider`,`source_session_id`) WHERE "cli_session_imports"."state" in ('preparing', 'forked', 'unknown', 'imported');--> statement-breakpoint
CREATE INDEX `cli_session_imports_provider_fork` ON `cli_session_imports` (`provider`,`fork_session_id`);--> statement-breakpoint
CREATE INDEX `cli_session_imports_conversation` ON `cli_session_imports` (`conversation_id`);--> statement-breakpoint
CREATE TABLE `cli_session_workspaces` (
	`project_id` text NOT NULL,
	`provider` text NOT NULL,
	`source_session_id` text NOT NULL,
	`worktree_id` text NOT NULL,
	`branch` text NOT NULL,
	`existing_registration` integer NOT NULL,
	`creation` text,
	PRIMARY KEY(`project_id`, `provider`, `source_session_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cli_session_workspaces_worktree` ON `cli_session_workspaces` (`worktree_id`);--> statement-breakpoint
ALTER TABLE `conversations` ADD `codex_import_tools` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `conversations` ADD `previous_import_cwd` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `keep_after_conversation` integer DEFAULT false NOT NULL;