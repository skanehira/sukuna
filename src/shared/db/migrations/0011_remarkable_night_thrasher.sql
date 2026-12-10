ALTER TABLE `conversations` ADD `provider` text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `provider` text DEFAULT 'claude' NOT NULL;