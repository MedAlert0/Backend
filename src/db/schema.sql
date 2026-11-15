-- MedAlert database schema (MySQL 8 / TiDB compatible).
-- Safe to run more than once: tables are only created when missing,
-- and lookup rows are only inserted when missing.
-- Run with:  npm run db:init

CREATE TABLE IF NOT EXISTS `dispense_status` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(30) NOT NULL,
  `description` varchar(100) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `frequency_type` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(30) NOT NULL,
  `description` varchar(100) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `user` (
  `id` int NOT NULL AUTO_INCREMENT,
  `username` varchar(50) NOT NULL,
  `email` varchar(254) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `fcm_token` text,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `username` (`username`),
  UNIQUE KEY `email` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `medication` (
  `id` int NOT NULL AUTO_INCREMENT,
  `name` varchar(100) NOT NULL,
  `compartment` int NOT NULL,
  `dosage_per_intake` int NOT NULL DEFAULT '1',
  `start_date` date NOT NULL,
  `end_date` date DEFAULT NULL,
  `scheduled_count` int DEFAULT NULL,
  `inserted_count` int DEFAULT NULL,
  `current_count` int DEFAULT NULL,
  `safe_timeframe` time DEFAULT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `medication_schedule` (
  `id` int NOT NULL AUTO_INCREMENT,
  `medication_id` int NOT NULL,
  `intake_time` time NOT NULL,
  `frequency_type_id` int NOT NULL,
  `interval_days` int DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `fk_schedule_medication` (`medication_id`),
  KEY `fk_schedule_frequency_type` (`frequency_type_id`),
  CONSTRAINT `fk_schedule_frequency_type` FOREIGN KEY (`frequency_type_id`) REFERENCES `frequency_type` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_schedule_medication` FOREIGN KEY (`medication_id`) REFERENCES `medication` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `dispense_event` (
  `id` int NOT NULL AUTO_INCREMENT,
  `scheduled_datetime` datetime NOT NULL,
  `status_id` int NOT NULL,
  `dispensed_at` datetime DEFAULT NULL,
  `resolved_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_scheduled_datetime` (`scheduled_datetime`),
  KEY `fk_event_status` (`status_id`),
  CONSTRAINT `fk_event_status` FOREIGN KEY (`status_id`) REFERENCES `dispense_status` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `dispense_event_medication` (
  `id` int NOT NULL AUTO_INCREMENT,
  `medication_id` int NOT NULL,
  `dispense_event_id` int NOT NULL,
  `quantity` int NOT NULL DEFAULT '1',
  `compartment` int DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `fk_event_med_medication` (`medication_id`),
  KEY `fk_event_med_event` (`dispense_event_id`),
  CONSTRAINT `fk_event_med_event` FOREIGN KEY (`dispense_event_id`) REFERENCES `dispense_event` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_event_med_medication` FOREIGN KEY (`medication_id`) REFERENCES `medication` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Lookup data. The code relies on these exact IDs (e.g. 1 = pending, 2 = dispensed).
INSERT IGNORE INTO `dispense_status` (`id`, `name`, `description`) VALUES
  (1, 'pending',   'Scheduled and waiting to be dispensed'),
  (2, 'dispensed', 'Successfully dispensed by the device'),
  (3, 'missed',    'Not taken within the safe timeframe'),
  (4, 'failed',    'When something goes wrong the users marks it as failed'),
  (5, 'taken',     'The cup was taken from the holder, confirming that the user took their medicine');

INSERT IGNORE INTO `frequency_type` (`id`, `name`, `description`) VALUES
  (1, 'daily',    'Taken every day at the scheduled time'),
  (2, 'interval', 'Taken repeatedly based on interval_days');
