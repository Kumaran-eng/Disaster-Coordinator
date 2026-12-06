import pg from 'pg';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.PG_POOL_SIZE || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

export async function initializeDatabase() {
  await pool.query(\`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('people', 'food', 'rescue', 'hospital')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS user_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS user_sessions_user_id_idx ON user_sessions(user_id);

    CREATE TABLE IF NOT EXISTS team_profiles (
      user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('food', 'rescue', 'hospital')),
      location_label TEXT NOT NULL,
      latitude DOUBLE PRECISION NOT NULL,
      longitude DOUBLE PRECISION NOT NULL,
      food_people INTEGER,
      rescue_teams INTEGER,
      equipment TEXT[] NOT NULL DEFAULT '{}',
      ambulances INTEGER,
      beds INTEGER,
      doctors INTEGER,
      available BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS team_profiles_role_available_idx ON team_profiles(role, available);

    CREATE TABLE IF NOT EXISTS help_requests (
      id UUID PRIMARY KEY,
      thread_id UUID NOT NULL,
      requester_id UUID NOT NULL REFERENCES users(id),
      raw_message TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('food', 'rescue', 'hospital', 'other')),
      people_count INTEGER,
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK (urgency IN ('normal', 'urgent', 'critical')),
      location_label TEXT NOT NULL,
      latitude DOUBLE PRECISION NOT NULL,
      longitude DOUBLE PRECISION NOT NULL,
      status TEXT NOT NULL DEFAULT 'triaging' CHECK (status IN ('triaging', 'offered', 'assigned', 'unmatched', 'needs_human', 'completed')),
      assigned_team_id UUID REFERENCES users(id),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS help_requests_requester_created_idx ON help_requests(requester_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS help_requests_status_created_idx ON help_requests(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS assignments (
      id UUID PRIMARY KEY,
      request_id UUID NOT NULL REFERENCES help_requests(id) ON DELETE CASCADE,
      team_id UUID NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK (status IN ('offered', 'accepted', 'declined', 'completed')),
      distance_km DOUBLE PRECISION NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      responded_at TIMESTAMPTZ,
      UNIQUE(request_id, team_id)
    );
    CREATE INDEX IF NOT EXISTS assignments_team_created_idx ON assignments(team_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS assignments_request_status_idx ON assignments(request_id, status);

    CREATE TABLE IF NOT EXISTS notifications (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      read_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications(user_id, created_at DESC);
  \`);
}

export async function closeDatabase() {
  await pool.end();
}
