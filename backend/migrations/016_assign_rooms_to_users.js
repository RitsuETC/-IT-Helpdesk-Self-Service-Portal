const db = require('../db');

async function migrate() {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE login ADD COLUMN IF NOT EXISTS id_ruangan INTEGER REFERENCES unit(id) ON DELETE RESTRICT');
    await client.query('CREATE INDEX IF NOT EXISTS idx_login_id_ruangan ON login(id_ruangan)');
    await client.query('COMMIT');
    console.log('Migration 016 applied: user accounts can be assigned a room');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Migration failed:', error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await db.end();
  }
}

migrate();