CREATE INDEX IF NOT EXISTS models_v2_profile_created ON models_v2(profile, created_at DESC);
CREATE INDEX IF NOT EXISTS captures_v2_created ON captures_v2(created_at DESC);
CREATE INDEX IF NOT EXISTS capture_jobs_v2_active ON capture_jobs_v2(status, profile, ends_at);
