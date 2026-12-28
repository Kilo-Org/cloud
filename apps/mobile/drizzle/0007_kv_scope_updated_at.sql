CREATE INDEX `kv_scope_updated_at` ON `kv` (`scope`,`updated_at`,`k`);--> statement-breakpoint
CREATE INDEX `kv_scope_blank_candidate_updated_at` ON `kv` (`scope`,`updated_at`,`k`) WHERE (CASE WHEN json_valid(`v`) THEN json_type(`v`) = 'text' AND json_extract(`v`, '$') NOT GLOB '*[!-~]*' ELSE 0 END);
