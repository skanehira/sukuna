CREATE TABLE `timeline_imports` (
	`conversation_id` text PRIMARY KEY NOT NULL,
	`journal` text NOT NULL,
	`reports` text NOT NULL,
	`comments` text NOT NULL,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `timeline_reports` (
	`conversation_id` text NOT NULL,
	`through_seq` integer NOT NULL,
	`created_at` integer NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`conversation_id`, `through_seq`),
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `conversations` ADD `timeline_seed` text;