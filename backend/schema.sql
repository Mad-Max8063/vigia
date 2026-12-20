CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS weather_snapshots (
    id BIGSERIAL PRIMARY KEY,
    zone_id TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    source TEXT NOT NULL DEFAULT 'ERA5',
    temp_c DOUBLE PRECISION,
    humidity_pct DOUBLE PRECISION,
    pressure_hpa DOUBLE PRECISION,
    pressure_delta_3h DOUBLE PRECISION,
    wind_speed_kmh DOUBLE PRECISION,
    wind_gust_kmh DOUBLE PRECISION,
    wind_dir_deg INTEGER,
    rain_1h_mm DOUBLE PRECISION,
    rain_24h_mm DOUBLE PRECISION,
    rain_72h_mm DOUBLE PRECISION,
    lightning_count_30km INTEGER NOT NULL DEFAULT 0,
    cape_jkg DOUBLE PRECISION,
    pm25 DOUBLE PRECISION,
    pm10 DOUBLE PRECISION,
    visibility_m DOUBLE PRECISION,
    day_of_year INTEGER,
    state_vector VECTOR(16) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_weather_snapshots_zone_time
    ON weather_snapshots (zone_id, observed_at DESC);

CREATE INDEX IF NOT EXISTS idx_weather_snapshots_state_vector_hnsw
    ON weather_snapshots
    USING hnsw (state_vector vector_l2_ops);

CREATE TABLE IF NOT EXISTS event_outcomes (
    id BIGSERIAL PRIMARY KEY,
    snapshot_id BIGINT NOT NULL REFERENCES weather_snapshots(id) ON DELETE CASCADE,
    activity_type TEXT NOT NULL,
    severity TEXT NOT NULL,
    lead_time_min INTEGER,
    notes TEXT,
    confirmed_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_event_outcomes_snapshot_id
    ON event_outcomes (snapshot_id);

CREATE INDEX IF NOT EXISTS idx_event_outcomes_activity_severity
    ON event_outcomes (activity_type, severity);
