const db = require('../db');

async function migrate() {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE asset ADD COLUMN IF NOT EXISTS in_service_date DATE');
    await client.query(`
      CREATE TABLE IF NOT EXISTS master_product_sparepart (
        id_master_product INTEGER NOT NULL REFERENCES master_product(id) ON DELETE CASCADE,
        id_master_sparepart INTEGER NOT NULL REFERENCES master_sparepart(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (id_master_product, id_master_sparepart)
      )
    `);
    await client.query('CREATE INDEX IF NOT EXISTS idx_master_product_sparepart_part ON master_product_sparepart(id_master_sparepart)');
    await client.query('COMMIT');
    console.log('Migration 017 applied: asset service dates and compatible spareparts created');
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