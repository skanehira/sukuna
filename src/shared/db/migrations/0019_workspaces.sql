CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspaces_name_unique` ON `workspaces` (`name`);--> statement-breakpoint
INSERT INTO workspaces (id, name, created_at) VALUES ('00000000000000000000000000', 'デフォルト', 0);
--> statement-breakpoint
ALTER TABLE `projects` ADD `workspace_id` text DEFAULT '00000000000000000000000000' NOT NULL;