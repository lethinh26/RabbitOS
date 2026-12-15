-- Distinguish urgent semantic review from ordinary slots. Global cap four;
-- at most three ordinary jobs regardless of whether urgent jobs arrive first.
ALTER TABLE ai_admissions ADD COLUMN urgent boolean NOT NULL DEFAULT false;
