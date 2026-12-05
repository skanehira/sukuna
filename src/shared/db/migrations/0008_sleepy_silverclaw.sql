ALTER TABLE `conversations` ADD `no_question_turn_at` integer;--> statement-breakpoint
UPDATE `conversations` SET `no_question_turn_at` = (SELECT max(`created_at`) FROM `conversation_events` WHERE `conversation_events`.`conversation_id` = `conversations`.`id` AND `conversation_events`.`type` = 'turn_end');
