CREATE TABLE `gelatoVolumeReadings` (
	`id` int AUTO_INCREMENT NOT NULL,
	`storeId` int NOT NULL,
	`businessDate` varchar(10) NOT NULL,
	`gelatoVolumeShiftType` enum('opening','closing') NOT NULL,
	`liters` decimal(10,2) NOT NULL,
	`submittedByUserId` int NOT NULL,
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `gelatoVolumeReadings_id` PRIMARY KEY(`id`),
	CONSTRAINT `uq_gelatoVolumeReadings_store_date_shift` UNIQUE(`storeId`,`businessDate`,`gelatoVolumeShiftType`)
);
--> statement-breakpoint
ALTER TABLE `gelatoVolumeReadings` ADD CONSTRAINT `gelatoVolumeReadings_storeId_stores_id_fk` FOREIGN KEY (`storeId`) REFERENCES `stores`(`id`) ON DELETE restrict ON UPDATE cascade;