const express = require('express');
const db = require('../db');
const verifyToken = require('../middleware/verifyToken');
const authorizeRole = require('../middleware/roleMiddleware');
const { logAudit } = require('../utils/audit');

const router = express.Router();
router.use(verifyToken, authorizeRole('admin', 'teknisi'));
const workRoles = authorizeRole('admin', 'teknisi');
// Administrators and technicians manage operational inventory records.
const adminOnly = workRoles;

const positiveInt = (value) => Number.isInteger(Number(value)) && Number(value) > 0;
const nonNegativeNumber = (value) => value === '' || value == null || (Number.isFinite(Number(value)) && Number(value) >= 0);
const maintenanceTypes = new Set(['Preventive', 'Corrective', 'Inspection']);
const maintenanceStatuses = new Set(['scheduled', 'in_progress', 'completed', 'cancelled']);
function maintenanceTargets(body) {
  const idAsset = body.id_asset === '' || body.id_asset == null ? null : Number(body.id_asset);
  const idSparepart = body.id_sparepart === '' || body.id_sparepart == null ? null : Number(body.id_sparepart);
  const sparepartQuantity = Number(body.sparepart_quantity || 1);
  if ((idAsset != null && !positiveInt(idAsset)) || (idSparepart != null && !positiveInt(idSparepart))) return null;
  if (idAsset == null && idSparepart == null) return null;
  if (idSparepart != null && !positiveInt(sparepartQuantity)) return null;
  return { idAsset, idSparepart, sparepartQuantity };
}

const validateNonNegative = (res, values, label = 'Harga') => {
  if (values.every(nonNegativeNumber)) return true;
  res.status(400).json({ message: `${label} tidak boleh bernilai negatif atau tidak valid` });
  return false;
};
const validateMaintenanceValues = (res, body) => {
  if (!maintenanceTargets(body)) {
    res.status(400).json({ message: 'Pilih minimal satu aset atau sparepart dan isi jumlah sparepart dengan benar' });
    return false;
  }
  if (!maintenanceTypes.has(body.maintenance_type)) {
    res.status(400).json({ message: 'Jenis maintenance tidak valid' });
    return false;
  }
  if (body.status && !maintenanceStatuses.has(body.status)) {
    res.status(400).json({ message: 'Status maintenance tidak valid' });
    return false;
  }
  return true;
};
const dateValue = (value) => value || null;
const changedValues = (before, after, fields) => Object.fromEntries(fields.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null)).map((field) => [field, { before: before[field] ?? null, after: after[field] ?? null }]));

router.get('/setup', async (_req, res) => {
  try {
    const [categories, sparepartCategories, rooms, users, tickets, masterProducts, masterSpareparts] = await Promise.all([
      db.query('SELECT id, name FROM asset_category ORDER BY name'),
      db.query('SELECT id, name FROM sparepart_category ORDER BY name'),
      db.query('SELECT id, ruangan FROM unit ORDER BY ruangan'),
      db.query('SELECT id, "Nama" AS name, email, role FROM login ORDER BY "Nama"'),
      db.query('SELECT id, judul FROM tiket ORDER BY id DESC LIMIT 100'),
      db.query(`SELECT mp.*, COALESCE(array_agg(mps.id_master_sparepart ORDER BY mps.id_master_sparepart) FILTER (WHERE mps.id_master_sparepart IS NOT NULL), '{}') AS compatible_sparepart_ids FROM master_product mp LEFT JOIN master_product_sparepart mps ON mps.id_master_product = mp.id GROUP BY mp.id ORDER BY mp.product_name`),
      db.query('SELECT * FROM master_sparepart ORDER BY sparepart_name')
    ]);
    
    res.json({ 
      data: { 
        categories: categories.rows, 
        sparepartCategories: sparepartCategories.rows, 
        rooms: rooms.rows, 
        users: users.rows, 
        tickets: tickets.rows,
        masterProducts: masterProducts.rows,
        masterSpareparts: masterSpareparts.rows
      } 
    });
  } catch (error) { 
    res.status(500).json({ message: 'Gagal mengambil data referensi inventaris', error: error.message }); 
  }
});

router.get('/dashboard', async (_req, res) => {
  try {
    const { rows } = await db.query(`
      SELECT
        (SELECT count(*) FROM asset) AS total_assets,
        (SELECT count(*) FROM asset WHERE status = 'available') AS available_assets,
        (SELECT count(*) FROM asset WHERE status IN ('in_use', 'used', 'digunakan')) AS in_use_assets,
        (SELECT count(*) FROM asset WHERE condition IN ('broken', 'rusak')) AS broken_assets,
        (SELECT coalesce(sum(stock), 0) FROM sparepart) AS total_spareparts,
        (SELECT count(*) FROM sparepart WHERE stock <= min_stock) AS low_stock_spareparts,
        (SELECT count(*) FROM maintenance WHERE status IN ('scheduled', 'in_progress', 'berjalan')) AS active_maintenance,
        (SELECT count(*) FROM procurement WHERE status IN ('submitted', 'approved', 'ordered', 'in_progress', 'berjalan')) AS active_procurement
    `);
    res.json({ data: rows[0] });
  } catch (error) { res.status(500).json({ message: 'Gagal mengambil dashboard inventaris', error: error.message }); }
});

const masterProductFields = ['sku_code', 'product_name', 'id_category', 'default_price', 'specifications'];
const compatibleSparepartIds = (value) => {
  if (value == null) return null;
  if (!Array.isArray(value)) throw Object.assign(new Error('Daftar sparepart kompatibel tidak valid'), { status: 400 });
  const ids = [...new Set(value.map(Number))];
  if (ids.some((id) => !Number.isInteger(id) || id <= 0)) throw Object.assign(new Error('Pilihan sparepart kompatibel tidak valid'), { status: 400 });
  return ids;
};
async function syncCompatibleSpareparts(client, productId, ids) {
  if (ids == null) return;
  if (ids.length) {
    const result = await client.query('SELECT id FROM master_sparepart WHERE id = ANY($1::int[])', [ids]);
    if (result.rowCount !== ids.length) throw Object.assign(new Error('Master sparepart tidak ditemukan'), { status: 400 });
  }
  await client.query('DELETE FROM master_product_sparepart WHERE id_master_product = $1', [productId]);
  for (const id of ids) {
    await client.query('INSERT INTO master_product_sparepart (id_master_product, id_master_sparepart) VALUES ($1, $2)', [productId, id]);
  }
}

router.post('/master-products', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    const { sku_code, product_name, id_category, default_price, specifications } = req.body;
    const compatibleIds = compatibleSparepartIds(req.body.compatible_sparepart_ids);
    if (!sku_code?.trim() || !product_name?.trim()) {
      return res.status(400).json({ message: 'SKU dan nama produk wajib diisi' });
    }
    if (!validateNonNegative(res, [default_price], 'Harga default')) return;
    const values = [
      sku_code.trim(), product_name.trim(), id_category || null, default_price || null,
      specifications && typeof specifications === 'object' ? specifications : {}
    ];
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO master_product (${masterProductFields.join(', ')})
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      values
    );
    await syncCompatibleSpareparts(client, rows[0].id, compatibleIds);
    await logAudit(client, req, { action: 'CREATE_MASTER_PRODUCT', detail: `Menambahkan master produk ${rows[0].sku_code}`, entityType: 'master_product', entityId: rows[0].id });
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.status || (error.code === '23505' ? 409 : 500)).json({ message: error.message || 'Gagal menambah master produk', error: error.message });
  } finally { client.release(); }
});

router.put('/master-products/:id', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    const { sku_code, product_name, id_category, default_price, specifications } = req.body;
    const compatibleIds = compatibleSparepartIds(req.body.compatible_sparepart_ids);
    if (!sku_code?.trim() || !product_name?.trim()) return res.status(400).json({ message: 'SKU dan nama produk wajib diisi' });
    if (!validateNonNegative(res, [default_price], 'Harga default')) return;
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM master_product WHERE id = $1', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Master produk tidak ditemukan' });
    }
    const { rows } = await client.query(
      `UPDATE master_product
       SET sku_code = $1, product_name = $2, id_category = $3, default_price = $4, specifications = $5
       WHERE id = $6 RETURNING *`,
      [sku_code.trim(), product_name.trim(), id_category || null, default_price || null, specifications && typeof specifications === 'object' ? specifications : {}, req.params.id]
    );
    await syncCompatibleSpareparts(client, rows[0].id, compatibleIds);
    await logAudit(client, req, { action: 'UPDATE_MASTER_PRODUCT', detail: `Memperbarui master produk ${rows[0].sku_code}`, entityType: 'master_product', entityId: rows[0].id, metadata: { changes: changedValues(previous.rows[0], rows[0], masterProductFields), compatible_sparepart_ids: compatibleIds } });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) { await client.query('ROLLBACK'); res.status(error.status || (error.code === '23505' ? 409 : 500)).json({ message: error.message || 'Gagal mengubah master produk', error: error.message }); }
  finally { client.release(); }
});

router.delete('/master-products/:id', adminOnly, async (req, res) => {
  try {
    const result = await db.query('DELETE FROM master_product WHERE id = $1 RETURNING id, sku_code', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ message: 'Master produk tidak ditemukan' });
    await logAudit(db, req, { action: 'DELETE_MASTER_PRODUCT', detail: `Menghapus master produk ${result.rows[0].sku_code}`, entityType: 'master_product', entityId: result.rows[0].id });
    res.json({ message: 'Master produk berhasil dihapus' });
  } catch (error) { res.status(500).json({ message: 'Gagal menghapus master produk', error: error.message }); }
});

router.post('/master-spareparts', adminOnly, async (req, res) => {
  try {
    const { sku_code, sparepart_name, id_category, default_price, unit, min_stock, specifications } = req.body;
    if (!sku_code?.trim() || !sparepart_name?.trim()) return res.status(400).json({ message: 'SKU dan nama sparepart wajib diisi' });
    if (!validateNonNegative(res, [default_price, min_stock], 'Harga default atau stok minimum')) return;
    const { rows } = await db.query(
      `INSERT INTO master_sparepart (sku_code, sparepart_name, id_category, default_price, unit, min_stock, specifications)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [sku_code.trim(), sparepart_name.trim(), id_category || null, default_price || null, unit || 'pcs', min_stock || 0, specifications && typeof specifications === 'object' ? specifications : {}]
    );
    await logAudit(db, req, { action: 'CREATE_MASTER_SPAREPART', detail: `Menambahkan master sparepart ${rows[0].sku_code}`, entityType: 'master_sparepart', entityId: rows[0].id });
    res.status(201).json({ data: rows[0] });
  } catch (error) { res.status(error.code === '23505' ? 409 : 500).json({ message: error.code === '23505' ? 'SKU sudah digunakan' : 'Gagal menambah master sparepart', error: error.message }); }
});

router.put('/master-spareparts/:id', adminOnly, async (req, res) => {
  try {
    const { sku_code, sparepart_name, id_category, default_price, unit, min_stock, specifications } = req.body;
    if (!sku_code?.trim() || !sparepart_name?.trim()) return res.status(400).json({ message: 'SKU dan nama sparepart wajib diisi' });
    if (!validateNonNegative(res, [default_price, min_stock], 'Harga default atau stok minimum')) return;
    const previous = await db.query('SELECT * FROM master_sparepart WHERE id = $1', [req.params.id]);
    if (!previous.rowCount) return res.status(404).json({ message: 'Master sparepart tidak ditemukan' });
    const { rows } = await db.query(
      `UPDATE master_sparepart
       SET sku_code = $1, sparepart_name = $2, id_category = $3, default_price = $4, unit = $5, min_stock = $6, specifications = $7
       WHERE id = $8 RETURNING *`,
      [sku_code.trim(), sparepart_name.trim(), id_category || null, default_price || null, unit || 'pcs', Number(min_stock || 0), specifications && typeof specifications === 'object' ? specifications : {}, req.params.id]
    );
    await logAudit(db, req, { action: 'UPDATE_MASTER_SPAREPART', detail: `Memperbarui master sparepart ${rows[0].sku_code}`, entityType: 'master_sparepart', entityId: rows[0].id, metadata: { changes: changedValues(previous.rows[0], rows[0], ['sku_code', 'sparepart_name', 'id_category', 'default_price', 'unit', 'min_stock', 'specifications']) } });
    res.json({ data: rows[0] });
  } catch (error) { res.status(error.code === '23505' ? 409 : 500).json({ message: error.code === '23505' ? 'SKU sudah digunakan' : 'Gagal mengubah master sparepart', error: error.message }); }
});

router.delete('/master-spareparts/:id', adminOnly, async (req, res) => {
  try {
    const result = await db.query('DELETE FROM master_sparepart WHERE id = $1 RETURNING id, sku_code', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ message: 'Master sparepart tidak ditemukan' });
    await logAudit(db, req, { action: 'DELETE_MASTER_SPAREPART', detail: `Menghapus master sparepart ${result.rows[0].sku_code}`, entityType: 'master_sparepart', entityId: result.rows[0].id });
    res.json({ message: 'Master sparepart berhasil dihapus' });
  } catch (error) { res.status(500).json({ message: 'Gagal menghapus master sparepart', error: error.message }); }
});

router.get('/assets', async (req, res) => {
  try {
    const values = [];
    const filters = [];
    const add = (sql, value) => { values.push(value); filters.push(sql.replace('?', `$${values.length}`)); };
    if (req.query.search) { values.push(`%${req.query.search}%`); filters.push(`(a.asset_code ILIKE $${values.length} OR a.brand_model ILIKE $${values.length} OR a.serial_number ILIKE $${values.length})`); }
    if (req.query.category) add('a.id_category = ?', req.query.category);
    if (req.query.location) add('a.id_ruangan = ?', req.query.location);
    if (req.query.status) add('a.status = ?', req.query.status);
    if (req.query.condition) add('a.condition = ?', req.query.condition);
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    const result = await db.query(`SELECT a.*, c.name AS category_name, u.ruangan, l."Nama" AS user_name, mp.sku_code AS master_sku, mp.product_name, COALESCE((SELECT json_agg(json_build_object('id', ms.id, 'sku_code', ms.sku_code, 'sparepart_name', ms.sparepart_name, 'unit', ms.unit, 'stock', COALESCE(s.stock, 0))) FROM master_product_sparepart mps JOIN master_sparepart ms ON ms.id = mps.id_master_sparepart LEFT JOIN sparepart s ON s.id_master_sparepart = ms.id WHERE mps.id_master_product = a.id_master_product), '[]'::json) AS compatible_spareparts FROM asset a LEFT JOIN asset_category c ON c.id = a.id_category LEFT JOIN unit u ON u.id = a.id_ruangan LEFT JOIN login l ON l.id = a.id_user LEFT JOIN master_product mp ON mp.id = a.id_master_product ${where} ORDER BY a.id_asset DESC`, values);
    res.json({ data: result.rows });
  } catch (error) { res.status(500).json({ message: 'Gagal mengambil aset', error: error.message }); }
});

const assetFields = ['asset_code', 'id_ruangan', 'id_category', 'id_master_product', 'id_user', 'brand_model', 'serial_number', 'purchase_year', 'in_service_date', 'price', 'stock', 'status', 'condition', 'notes', 'specifications'];
router.post('/assets', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    const { asset_code, id_ruangan } = req.body;
    const unitCount = Number(req.body.unit_count || 1);
    if (!asset_code?.trim() || !positiveInt(id_ruangan)) return res.status(400).json({ message: 'Kode aset dan lokasi wajib diisi' });
    if (!positiveInt(unitCount) || unitCount > 100) return res.status(400).json({ message: 'Jumlah unit harus antara 1 dan 100' });
    if (!validateNonNegative(res, [req.body.price, req.body.stock], 'Harga atau stok')) return;
    
    const values = assetFields.map((field) => {
      const value = req.body[field];
      if (field === 'status') return value || 'available';
      if (field === 'condition') return value || 'good';
      if (field === 'stock') return value === '' || value == null ? 0 : Number(value);
      if (['id_category', 'id_master_product', 'id_user', 'serial_number', 'purchase_year', 'in_service_date', 'price', 'brand_model', 'notes'].includes(field)) return value || null;
      return value ?? null;
    });

    await client.query('BEGIN');
    const createdAssets = [];
    for (let index = 0; index < unitCount; index += 1) {
      const unitValues = [...values];
      const unitCode = unitCount === 1 ? asset_code.trim() : `${asset_code.trim()}-${String(index + 1).padStart(3, '0')}`;
      unitValues[assetFields.indexOf('asset_code')] = unitCode;
      unitValues[assetFields.indexOf('serial_number')] = `SN-${unitCode}`;
      if (unitCount > 1) unitValues[assetFields.indexOf('stock')] = 1;
      const { rows } = await client.query(`INSERT INTO asset (${assetFields.join(', ')}) VALUES (${unitValues.map((_, valueIndex) => `$${valueIndex + 1}`).join(', ')}) RETURNING *`, unitValues);
      createdAssets.push(rows[0]);
      if (Number(rows[0].stock) > 0) {
        await client.query(
          `INSERT INTO asset_movement (id_asset, to_location, movement_type, notes, id_pic, quantity, asset_quantity)
           VALUES ($1, $2, 'INITIAL_STOCK', $3, $4, $5, $5)`,
          [rows[0].id_asset, rows[0].id_ruangan, 'Pencatatan stok awal aset', req.user.id, Number(rows[0].stock)]
        );
      }
    }
    await logAudit(client, req, { action: 'CREATE_ASSET', detail: `Menambahkan ${unitCount} unit ${createdAssets[0].brand_model || createdAssets[0].asset_code}`, entityType: 'asset', entityId: createdAssets[0].id_asset, metadata: { unit_count: unitCount, asset_codes: createdAssets.map((item) => item.asset_code) } });
    await client.query('COMMIT');
    res.status(201).json({ data: createdAssets[0], units: createdAssets });
  } catch (error) { await client.query('ROLLBACK'); res.status(error.code === '23505' ? 409 : 500).json({ message: error.code === '23505' ? 'Kode atau serial number aset sudah digunakan' : 'Gagal menambah aset', error: error.message }); }
  finally { client.release(); }
});

router.put('/assets/:id', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    if (!validateNonNegative(res, [req.body.price, req.body.stock], 'Harga atau stok')) return;
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM asset WHERE id_asset = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Aset tidak ditemukan' });
    }
    const values = assetFields.map((field) => {
      if (field === 'serial_number') return req.body.serial_number || `SN-${req.body.asset_code || previous.rows[0].asset_code}`;
      return req.body[field] === '' ? null : req.body[field] ?? null;
    });
    values.push(req.params.id);
    const { rows } = await client.query(`UPDATE asset SET ${assetFields.map((field, i) => `${field} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id_asset = $${values.length} RETURNING *`, values);
    const stockBefore = Number(previous.rows[0].stock);
    const stockAfter = Number(rows[0].stock);
    const stockDelta = stockAfter - stockBefore;
    if (stockDelta !== 0) {
      await client.query(
        `INSERT INTO asset_movement (id_asset, from_location, to_location, movement_type, notes, id_pic, quantity, asset_quantity)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`,
        [rows[0].id_asset, previous.rows[0].id_ruangan, rows[0].id_ruangan, stockDelta > 0 ? 'STOCK_ADJUSTMENT_IN' : 'STOCK_ADJUSTMENT_OUT', 'Penyesuaian stok melalui edit aset', req.user.id, Math.abs(stockDelta)]
      );
    }
    if (Number(previous.rows[0].id_ruangan) !== Number(rows[0].id_ruangan)) {
      await client.query(
        `INSERT INTO asset_movement (id_asset, from_location, to_location, movement_type, notes, id_pic, quantity, asset_quantity)
         VALUES ($1, $2, $3, 'TRANSFER', $4, $5, 0, 0)`,
        [rows[0].id_asset, previous.rows[0].id_ruangan, rows[0].id_ruangan, 'Perubahan lokasi melalui edit aset', req.user.id]
      );
    }
    await logAudit(client, req, { action: 'UPDATE_ASSET', detail: `Memperbarui aset ${rows[0].asset_code}`, entityType: 'asset', entityId: rows[0].id_asset });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) { await client.query('ROLLBACK'); res.status(500).json({ message: 'Gagal mengubah aset', error: error.message }); }
  finally { client.release(); }
});

router.delete('/assets/:id', adminOnly, async (req, res) => {
  try {
    const result = await db.query('DELETE FROM asset WHERE id_asset = $1 RETURNING id_asset, asset_code', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ message: 'Aset tidak ditemukan' });
    await logAudit(db, req, { action: 'DELETE_ASSET', detail: `Menghapus aset ${result.rows[0].asset_code}`, entityType: 'asset', entityId: result.rows[0].id_asset });
    res.json({ message: 'Aset berhasil dihapus' });
  } catch (error) { res.status(409).json({ message: 'Aset tidak dapat dihapus karena masih memiliki riwayat', error: error.message }); }
});

router.get('/spareparts', async (req, res) => {
  try {
    const values = [];
    let where = '';
    if (req.query.search) { values.push(`%${req.query.search}%`); where = 'WHERE s.name ILIKE $1 OR s.supplier ILIKE $1'; }
    if (req.query.category) { values.push(req.query.category); where += `${where ? ' AND' : 'WHERE'} s.id_category = $${values.length}`; }
    const { rows } = await db.query(`SELECT s.*, c.name AS category_name, ms.sku_code AS master_sku FROM sparepart s LEFT JOIN sparepart_category c ON c.id = s.id_category LEFT JOIN master_sparepart ms ON ms.id = s.id_master_sparepart ${where} ORDER BY s.id DESC`, values);
    res.json({ data: rows });
  } catch (error) { res.status(500).json({ message: 'Gagal mengambil sparepart', error: error.message }); }
});

const sparepartFields = ['name', 'id_category', 'id_master_sparepart', 'stock', 'min_stock', 'unit', 'price', 'supplier', 'notes'];
router.post('/spareparts', adminOnly, async (req, res) => {
  const client = await db.connect();
  try { 
    if (!req.body.name?.trim()) return res.status(400).json({ message: 'Nama sparepart wajib diisi' });
    if (!validateNonNegative(res, [req.body.price, req.body.stock, req.body.min_stock], 'Harga atau stok')) return;
    const values = sparepartFields.map((field) => {
      const value = req.body[field];
      if (field === 'name') return value.trim();
      if (field === 'unit') return value || 'pcs';
      if (field === 'stock' || field === 'min_stock') return value === '' || value == null ? 0 : Number(value);
      if (['id_category', 'id_master_sparepart', 'price', 'supplier', 'notes'].includes(field)) return value || null;
      return value ?? null;
    });
    await client.query('BEGIN');
    const existing = values[2]
      ? await client.query('SELECT * FROM sparepart WHERE id_master_sparepart = $1 FOR UPDATE', [values[2]])
      : await client.query(
        'SELECT * FROM sparepart WHERE LOWER(name) = LOWER($1) AND id_category IS NOT DISTINCT FROM $2 FOR UPDATE',
        [values[0], values[1]]
      );
    if (existing.rowCount) {
      const previous = existing.rows[0];
      const { rows } = await client.query(
        `UPDATE sparepart SET stock = stock + $1, min_stock = $2, unit = $3, price = COALESCE($4, price), supplier = COALESCE($5, supplier), notes = COALESCE($6, notes), updated_at = NOW() WHERE id = $7 RETURNING *`,
        [values[3], values[4], values[5], values[6], values[7], values[8], previous.id]
      );
      if (Number(values[3]) > 0) {
        await client.query(
          `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, notes, id_pic, stock_before, stock_after)
           VALUES ($1, 'MASUK', $2, $3, $4, $5, $6)`,
          [rows[0].id, Number(values[3]), 'Penambahan stok melalui form inventaris', req.user.id, Number(previous.stock), Number(rows[0].stock)]
        );
      }
      await logAudit(client, req, { action: 'UPDATE_SPAREPART', detail: `Menambah stok sparepart ${rows[0].name}: ${previous.stock} → ${rows[0].stock}`, entityType: 'sparepart', entityId: rows[0].id, metadata: { changes: { stock: { before: previous.stock, after: rows[0].stock } } } });
      await client.query('COMMIT');
      return res.json({ data: rows[0], message: 'Stok sparepart yang sudah ada berhasil ditambahkan' });
    }
    const { rows } = await client.query(`INSERT INTO sparepart (${sparepartFields.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, values);
    if (Number(rows[0].stock) > 0) {
      await client.query(
        `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, notes, id_pic, stock_before, stock_after)
         VALUES ($1, 'MASUK', $2, $3, $4, 0, $2)`,
        [rows[0].id, Number(rows[0].stock), 'Stok awal sparepart', req.user.id]
      );
    }
    await logAudit(client, req, { action: 'CREATE_SPAREPART', detail: `Menambahkan sparepart ${rows[0].name}`, entityType: 'sparepart', entityId: rows[0].id });
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] }); 
  }
  catch (error) { await client.query('ROLLBACK'); res.status(500).json({ message: 'Gagal menambah sparepart', error: error.message }); }
  finally { client.release(); }
});

router.put('/spareparts/:id', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    if (!validateNonNegative(res, [req.body.price, req.body.stock, req.body.min_stock], 'Harga atau stok')) return;
    const values = sparepartFields.map((field) => {
      const value = req.body[field];
      if (field === 'unit') return value || 'pcs';
      if (field === 'stock' || field === 'min_stock') return value === '' || value == null ? 0 : Number(value);
      if (['id_category', 'id_master_sparepart', 'price', 'supplier', 'notes'].includes(field)) return value || null;
      return value ?? null;
    });
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM sparepart WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Sparepart tidak ditemukan' });
    }
    values.push(req.params.id);
    const { rows } = await client.query(`UPDATE sparepart SET ${sparepartFields.map((field, i) => `${field} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
    const stockBefore = Number(previous.rows[0].stock);
    const stockAfter = Number(rows[0].stock);
    const delta = stockAfter - stockBefore;
    if (delta !== 0) {
      await client.query(
        `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, notes, id_pic, stock_before, stock_after)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [rows[0].id, delta > 0 ? 'MASUK' : 'KELUAR', Math.abs(delta), 'Penyesuaian stok melalui edit sparepart', req.user.id, stockBefore, stockAfter]
      );
    }
    await logAudit(client, req, { action: 'UPDATE_SPAREPART', detail: `Memperbarui sparepart ${rows[0].name}`, entityType: 'sparepart', entityId: rows[0].id });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  }
  catch (error) { await client.query('ROLLBACK'); res.status(500).json({ message: 'Gagal mengubah sparepart', error: error.message }); }
  finally { client.release(); }
});

router.delete('/spareparts/:id', adminOnly, async (req, res) => {
  try { const result = await db.query('DELETE FROM sparepart WHERE id = $1 RETURNING id, name', [req.params.id]); if (!result.rowCount) return res.status(404).json({ message: 'Sparepart tidak ditemukan' }); await logAudit(db, req, { action: 'DELETE_SPAREPART', detail: `Menghapus sparepart ${result.rows[0].name}`, entityType: 'sparepart', entityId: result.rows[0].id }); res.json({ message: 'Sparepart berhasil dihapus' }); }
  catch (error) { res.status(409).json({ message: 'Sparepart tidak dapat dihapus karena memiliki transaksi', error: error.message }); }
});

router.get('/movements', async (_req, res) => { try { const { rows } = await db.query(`SELECT m.*, COALESCE(a.asset_code, s.name) AS item_name, a.asset_code, s.name AS sparepart_name, u1.ruangan AS from_room, u2.ruangan AS to_room, l."Nama" AS user_name, p."Nama" AS pic_name FROM asset_movement m LEFT JOIN asset a ON a.id_asset = m.id_asset LEFT JOIN sparepart s ON s.id = m.id_sparepart LEFT JOIN unit u1 ON u1.id = m.from_location LEFT JOIN unit u2 ON u2.id = m.to_location LEFT JOIN login l ON l.id = m.id_user LEFT JOIN login p ON p.id = m.id_pic ORDER BY m.movement_date DESC`); res.json({ data: rows }); } catch (error) { res.status(500).json({ message: 'Gagal mengambil pergerakan inventaris', error: error.message }); } });
router.post('/movements', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    const { id_asset, id_sparepart, id_user, from_location, to_location, movement_type, movement_date, condition, notes, id_pic, id_tiket, asset_quantity = 0, sparepart_quantity = 0 } = req.body;
    const assetSelected = positiveInt(id_asset); const sparepartSelected = positiveInt(id_sparepart);
    const assetQty = Number(asset_quantity || 0); const partQty = Number(sparepart_quantity || 0);
    if ((!assetSelected && !sparepartSelected) || !movement_type) return res.status(400).json({ message: 'Pilih aset, sparepart, atau keduanya' });
    if ((assetSelected && !positiveInt(assetQty)) || (sparepartSelected && !positiveInt(partQty))) return res.status(400).json({ message: 'Jumlah setiap item harus lebih dari nol' });
    await client.query('BEGIN');
    let assetName = null; let partName = null;
    if (assetSelected) { const asset = await client.query('SELECT asset_code, stock FROM asset WHERE id_asset = $1 FOR UPDATE', [id_asset]); if (!asset.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Aset tidak ditemukan' }); } if (Number(asset.rows[0].stock) < assetQty) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Stok aset tidak mencukupi' }); } assetName = asset.rows[0].asset_code; await client.query('UPDATE asset SET stock = stock - $1, id_user = COALESCE($2, id_user), id_ruangan = COALESCE($3, id_ruangan), condition = COALESCE($4, condition), updated_at = NOW() WHERE id_asset = $5', [assetQty, id_user || null, to_location || null, condition || null, id_asset]); }
    let partStockBefore = null;
    let partStockAfter = null;
    if (sparepartSelected) { const part = await client.query('SELECT name, stock FROM sparepart WHERE id = $1 FOR UPDATE', [id_sparepart]); if (!part.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Sparepart tidak ditemukan' }); } if (Number(part.rows[0].stock) < partQty) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Stok sparepart tidak mencukupi' }); } partName = part.rows[0].name; partStockBefore = Number(part.rows[0].stock); partStockAfter = partStockBefore - partQty; await client.query('UPDATE sparepart SET stock = $1, updated_at = NOW() WHERE id = $2', [partStockAfter, id_sparepart]); }
    const result = await client.query('INSERT INTO asset_movement (id_asset, id_sparepart, id_user, from_location, to_location, movement_type, movement_date, condition, notes, id_pic, quantity, asset_quantity, sparepart_quantity, id_tiket) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *', [assetSelected ? id_asset : null, sparepartSelected ? id_sparepart : null, id_user || null, from_location || null, to_location || null, movement_type, dateValue(movement_date), condition || null, notes || null, id_pic || req.user.id, assetQty + partQty, assetQty, partQty, id_tiket || null]);
    if (sparepartSelected) {
      await client.query(
        `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, id_tiket, id_movement, notes, id_pic, stock_before, stock_after)
         VALUES ($1, 'KELUAR', $2, $3, $4, $5, $6, $7, $8)`,
        [id_sparepart, partQty, id_tiket || null, result.rows[0].id, notes || `Pemakaian pada pergerakan ${movement_type}`, id_pic || req.user.id, partStockBefore, partStockAfter]
      );
    }
    const usedItems = [
      assetSelected && { type: 'Aset', id: Number(id_asset), name: assetName, quantity: assetQty },
      sparepartSelected && { type: 'Sparepart', id: Number(id_sparepart), name: partName, quantity: partQty },
    ].filter(Boolean);
    await logAudit(client, req, { action: 'MOVEMENT_INVENTORY', detail: `Pergerakan ${[assetName, partName].filter(Boolean).join(' + ')} (${movement_type})`, entityType: 'inventory_movement', entityId: result.rows[0].id, metadata: { from_location, to_location, used_items: usedItems } });
    await client.query('COMMIT');
    res.status(201).json({ data: result.rows[0] });
  } catch (error) { await client.query('ROLLBACK'); res.status(500).json({ message: 'Gagal mencatat pergerakan aset', error: error.message }); } finally { client.release(); }
});

router.put('/movements/:id', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    const { movement_type, movement_date, from_location, to_location, id_user, id_tiket, condition, notes, id_pic } = req.body;
    if (!movement_type?.trim()) return res.status(400).json({ message: 'Jenis pergerakan wajib diisi' });
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM asset_movement WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Pergerakan tidak ditemukan' });
    }
    const movement = previous.rows[0];
    if (['INITIAL_STOCK', 'STOCK_ADJUSTMENT_IN', 'STOCK_ADJUSTMENT_OUT', 'RECEIPT'].includes(movement.movement_type)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Pergerakan sistem dikunci agar histori stok tetap konsisten' });
    }
    const { rows } = await client.query(
      `UPDATE asset_movement
       SET movement_type = $1, movement_date = $2, from_location = $3, to_location = $4,
           id_user = $5, id_tiket = $6, condition = $7, notes = $8, id_pic = $9
       WHERE id = $10 RETURNING *`,
      [movement_type.trim(), dateValue(movement_date) || movement.movement_date, from_location || null, to_location || null, id_user || null, id_tiket || null, condition || null, notes || null, id_pic || movement.id_pic, req.params.id]
    );
    if (movement.id_asset && to_location) {
      await client.query('UPDATE asset SET id_ruangan = $1, id_user = COALESCE($2, id_user), condition = COALESCE($3, condition), updated_at = NOW() WHERE id_asset = $4', [to_location, id_user || null, condition || null, movement.id_asset]);
    }
    await logAudit(client, req, { action: 'UPDATE_INVENTORY_MOVEMENT', detail: `Memperbarui pergerakan inventaris #${movement.id}`, entityType: 'inventory_movement', entityId: movement.id, metadata: { stock_unchanged: true } });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ message: 'Gagal memperbarui pergerakan inventaris', error: error.message });
  } finally { client.release(); }
});

router.get('/transactions', async (_req, res) => { try { const { rows } = await db.query(`SELECT t.*, s.name AS sparepart_name, l."Nama" AS pic_name, tk.judul AS ticket_title FROM sparepart_transaction t JOIN sparepart s ON s.id = t.id_sparepart LEFT JOIN login l ON l.id = t.id_pic LEFT JOIN tiket tk ON tk.id = t.id_tiket ORDER BY t.transaction_date DESC`); res.json({ data: rows }); } catch (error) { res.status(500).json({ message: 'Gagal mengambil transaksi sparepart', error: error.message }); } });
router.post('/transactions', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    const { id_sparepart, transaction_type, quantity, transaction_date, id_tiket, notes, id_pic } = req.body;
    if (!positiveInt(id_sparepart) || !['MASUK', 'KELUAR'].includes(transaction_type) || !positiveInt(quantity)) return res.status(400).json({ message: 'Sparepart, jenis transaksi, dan jumlah wajib valid' });
    await client.query('BEGIN');
    const stock = await client.query('SELECT name, stock FROM sparepart WHERE id = $1 FOR UPDATE', [id_sparepart]);
    if (!stock.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ message: 'Sparepart tidak ditemukan' }); }
    const nextStock = Number(stock.rows[0].stock) + (transaction_type === 'MASUK' ? Number(quantity) : -Number(quantity));
    if (nextStock < 0) { await client.query('ROLLBACK'); return res.status(400).json({ message: 'Stok tidak mencukupi' }); }
    const result = await client.query('INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, transaction_date, id_tiket, notes, id_pic, stock_before, stock_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *', [id_sparepart, transaction_type, quantity, dateValue(transaction_date), id_tiket || null, notes || null, id_pic || req.user.id, Number(stock.rows[0].stock), nextStock]);
    await client.query('UPDATE sparepart SET stock = $1, updated_at = NOW() WHERE id = $2', [nextStock, id_sparepart]);
    await logAudit(client, req, { action: 'UPDATE_STOCK_SPAREPART', detail: `${transaction_type === 'MASUK' ? 'Menambah' : 'Mengurangi'} stok ${stock.rows[0].name} sebanyak ${quantity}`, entityType: 'sparepart', entityId: id_sparepart, metadata: { transaction_type, quantity: Number(quantity), before_stock: Number(stock.rows[0].stock), after_stock: nextStock, ticket_id: id_tiket || null } });
    await client.query('COMMIT');
    res.status(201).json({ data: result.rows[0] });
  } catch (error) { await client.query('ROLLBACK'); res.status(500).json({ message: 'Gagal mencatat transaksi sparepart', error: error.message }); } finally { client.release(); }
});

router.put('/transactions/:id', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    const { id_sparepart, transaction_type, quantity, transaction_date, id_tiket, notes } = req.body;
    if (!positiveInt(id_sparepart) || !['MASUK', 'KELUAR'].includes(transaction_type) || !positiveInt(quantity)) {
      return res.status(400).json({ message: 'Sparepart, jenis transaksi, dan jumlah wajib valid' });
    }

    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM sparepart_transaction WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Transaksi tidak ditemukan' });
    }
    if (previous.rows[0].id_maintenance || previous.rows[0].id_procurement || previous.rows[0].id_movement || /Penerimaan PO|pemakaian maintenance|pemakaian pada pergerakan|stok awal|penyesuaian stok/i.test(previous.rows[0].notes || '')) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Transaksi sistem tidak dapat diedit langsung. Edit record sumbernya agar histori tetap konsisten.' });
    }
    if (Number(previous.rows[0].id_sparepart) !== Number(id_sparepart) || previous.rows[0].transaction_type !== transaction_type || Number(previous.rows[0].quantity) !== Number(quantity)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Sparepart, jenis, dan jumlah transaksi adalah bagian dari ledger yang tidak dapat diubah. Catat transaksi koreksi baru untuk mengubah saldo.' });
    }

    const oldRecord = previous.rows[0];
    const result = await client.query(
      `UPDATE sparepart_transaction
       SET id_sparepart = $1, transaction_type = $2, quantity = $3,
           transaction_date = $4, id_tiket = $5, notes = $6
       WHERE id = $7 RETURNING *`,
      [id_sparepart, transaction_type, Number(quantity), dateValue(transaction_date) || oldRecord.transaction_date, id_tiket || null, notes || null, req.params.id]
    );
    await logAudit(client, req, { action: 'EDIT_SPAREPART_TRANSACTION', detail: `Mengedit transaksi sparepart #${req.params.id}`, entityType: 'sparepart_transaction', entityId: req.params.id, metadata: { old_sparepart_id: oldRecord.id_sparepart, new_sparepart_id: id_sparepart, old_quantity: oldRecord.quantity, new_quantity: Number(quantity) } });
    await client.query('COMMIT');
    res.json({ data: result.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ message: 'Gagal mengubah transaksi sparepart', error: error.message });
  } finally { client.release(); }
});

const maintenanceFields = ['id_asset', 'id_sparepart', 'sparepart_quantity', 'id_tiket', 'maintenance_type', 'start_date', 'end_date', 'complaint', 'action', 'result', 'cost', 'status', 'vendor', 'id_pic', 'notes'];
const maintenanceSelect = `SELECT m.*, a.asset_code, a.brand_model, s.name AS sparepart_name, l."Nama" AS pic_name, tk.judul AS ticket_title FROM maintenance m LEFT JOIN asset a ON a.id_asset = m.id_asset LEFT JOIN sparepart s ON s.id = m.id_sparepart LEFT JOIN login l ON l.id = m.id_pic LEFT JOIN tiket tk ON tk.id = m.id_tiket`;

async function applyMaintenanceSparepartDelta(client, req, { oldPartId, oldQuantity = 0, newPartId, newQuantity = 0, ticketId, maintenanceId }) {
  const deltas = new Map();
  if (positiveInt(oldPartId)) deltas.set(Number(oldPartId), Number(oldQuantity));
  if (positiveInt(newPartId)) deltas.set(Number(newPartId), (deltas.get(Number(newPartId)) || 0) - Number(newQuantity));
  const partIds = [...deltas.keys()].sort((left, right) => left - right);
  if (!partIds.length) return;

  const { rows } = await client.query(
    'SELECT id, name, stock FROM sparepart WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
    [partIds]
  );
  if (rows.length !== partIds.length) throw new Error('Sparepart maintenance tidak ditemukan');

  for (const part of rows) {
    const delta = deltas.get(Number(part.id));
    if (!delta) continue;
    const before = Number(part.stock);
    const after = before + delta;
    if (after < 0) {
      const error = new Error(`Stok ${part.name} tidak mencukupi`);
      error.code = 'INSUFFICIENT_SPAREPART_STOCK';
      throw error;
    }
    await client.query('UPDATE sparepart SET stock = $1, updated_at = NOW() WHERE id = $2', [after, part.id]);
    await client.query(
      `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, id_tiket, id_maintenance, notes, id_pic, stock_before, stock_after)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [part.id, delta > 0 ? 'MASUK' : 'KELUAR', Math.abs(delta), ticketId || null, maintenanceId, `Penyesuaian pemakaian maintenance #${maintenanceId}`, req.user.id, before, after]
    );
  }
}

async function maintenanceTicketId(value) {
  if (value === '' || value == null) return null;
  if (!positiveInt(value)) return undefined;
  const ticket = await db.query('SELECT id FROM tiket WHERE id = $1', [Number(value)]);
  return ticket.rowCount ? Number(value) : undefined;
}

router.get('/maintenance', async (_req, res) => { try { const { rows } = await db.query(`${maintenanceSelect} ORDER BY m.start_date DESC`); res.json({ data: rows }); } catch (error) { res.status(500).json({ message: 'Gagal mengambil maintenance', error: error.message }); } });
router.post('/maintenance', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    if (!validateNonNegative(res, [req.body.cost], 'Biaya')) return;
    if (!validateMaintenanceValues(res, req.body)) return;
    const targets = maintenanceTargets(req.body);
    const ticketId = await maintenanceTicketId(req.body.id_tiket);
    if (ticketId === undefined) return res.status(400).json({ message: 'Tiket yang dipilih tidak valid atau tidak ditemukan' });
    const values = maintenanceFields.map((field) => {
      if (field === 'id_asset') return targets.idAsset;
      if (field === 'id_sparepart') return targets.idSparepart;
      if (field === 'sparepart_quantity') return targets.sparepartQuantity;
      if (field === 'id_tiket') return ticketId;
      return req.body[field] ?? (field === 'id_pic' ? req.user.id : field === 'status' ? 'scheduled' : field === 'cost' ? 0 : null);
    });
    await client.query('BEGIN');
    const { rows } = await client.query(`INSERT INTO maintenance (${maintenanceFields.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, values);
    await applyMaintenanceSparepartDelta(client, req, { newPartId: targets.idSparepart, newQuantity: targets.sparepartQuantity, ticketId, maintenanceId: rows[0].id });
    if (ticketId && targets.idAsset) {
      await client.query('INSERT INTO ticket_asset (id_tiket, id_asset) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ticketId, rows[0].id_asset]);
    }
    await logAudit(client, req, { action: 'CREATE_MAINTENANCE', detail: `Mencatat maintenance${targets.idAsset ? ` aset #${targets.idAsset}` : ''}${targets.idSparepart ? ` sparepart #${targets.idSparepart} sejumlah ${targets.sparepartQuantity}` : ''}${ticketId ? ` untuk tiket HD-${ticketId}` : ''}`, entityType: 'maintenance', entityId: rows[0].id, metadata: { ticket_id: ticketId, id_asset: targets.idAsset, id_sparepart: targets.idSparepart, sparepart_quantity: targets.sparepartQuantity } });
    await client.query('COMMIT');
    res.status(201).json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.code === 'INSUFFICIENT_SPAREPART_STOCK' ? 400 : 500).json({ message: error.code === 'INSUFFICIENT_SPAREPART_STOCK' ? error.message : 'Gagal mencatat maintenance', error: error.message });
  } finally { client.release(); }
});

router.put('/maintenance/:id', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    if (!validateNonNegative(res, [req.body.cost], 'Biaya')) return;
    if (!validateMaintenanceValues(res, req.body)) return;
    const ticketId = await maintenanceTicketId(req.body.id_tiket);
    if (ticketId === undefined) return res.status(400).json({ message: 'Tiket yang dipilih tidak valid atau tidak ditemukan' });
    const targets = maintenanceTargets(req.body);
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM maintenance WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Maintenance tidak ditemukan' });
    }
    const values = maintenanceFields.map((field) => {
      if (field === 'id_asset') return targets.idAsset;
      if (field === 'id_sparepart') return targets.idSparepart;
      if (field === 'sparepart_quantity') return targets.sparepartQuantity;
      if (field === 'id_tiket') return ticketId;
      return req.body[field] ?? null;
    });
    values.push(req.params.id);
    await applyMaintenanceSparepartDelta(client, req, { oldPartId: previous.rows[0].id_sparepart, oldQuantity: previous.rows[0].sparepart_quantity, newPartId: targets.idSparepart, newQuantity: targets.sparepartQuantity, ticketId, maintenanceId: req.params.id });
    const { rows } = await client.query(`UPDATE maintenance SET ${maintenanceFields.map((field, i) => `${field} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
    if (ticketId && targets.idAsset) {
      await client.query('INSERT INTO ticket_asset (id_tiket, id_asset) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ticketId, rows[0].id_asset]);
    }
    await logAudit(client, req, { action: 'UPDATE_MAINTENANCE', detail: `Memperbarui maintenance #${rows[0].id}`, entityType: 'maintenance', entityId: rows[0].id, metadata: { ticket_id: ticketId, id_asset: targets.idAsset, id_sparepart: targets.idSparepart, sparepart_quantity: targets.sparepartQuantity } });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(error.code === 'INSUFFICIENT_SPAREPART_STOCK' ? 400 : 500).json({ message: error.code === 'INSUFFICIENT_SPAREPART_STOCK' ? error.message : 'Gagal mengubah maintenance', error: error.message });
  } finally { client.release(); }
});
router.delete('/maintenance/:id', workRoles, async (req, res) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM maintenance WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Maintenance tidak ditemukan' });
    }
    const record = previous.rows[0];
    await applyMaintenanceSparepartDelta(client, req, { oldPartId: record.id_sparepart, oldQuantity: record.sparepart_quantity, ticketId: record.id_tiket, maintenanceId: record.id });
    await client.query('DELETE FROM maintenance WHERE id = $1', [req.params.id]);
    await logAudit(client, req, { action: 'DELETE_MAINTENANCE', detail: `Menghapus maintenance #${record.id}`, entityType: 'maintenance', entityId: record.id });
    await client.query('COMMIT');
    res.json({ message: 'Maintenance berhasil dihapus' });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ message: 'Gagal menghapus maintenance', error: error.message });
  } finally { client.release(); }
});

const procurementFields = ['po_number', 'request_date', 'approval_date', 'received_date', 'supplier', 'status', 'total_cost', 'notes'];
async function recordProcurementReceipt(client, req, procurementId) {
  const { rows: details } = await client.query(
    'SELECT * FROM procurement_detail WHERE id_procurement = $1 ORDER BY id',
    [procurementId]
  );

  for (const detail of details) {
    if (positiveInt(detail.id_sparepart)) {
      const stock = await client.query(
        'SELECT name, stock FROM sparepart WHERE id = $1 FOR UPDATE',
        [detail.id_sparepart]
      );
      if (!stock.rowCount) throw new Error(`Sparepart pada detail PO ${detail.id} tidak ditemukan`);
      const before = Number(stock.rows[0].stock);
      const after = before + Number(detail.quantity);
      await client.query('UPDATE sparepart SET stock = $1, updated_at = NOW() WHERE id = $2', [after, detail.id_sparepart]);
      await client.query(
        `INSERT INTO sparepart_transaction (id_sparepart, transaction_type, quantity, notes, id_pic, id_procurement, stock_before, stock_after)
         VALUES ($1, 'MASUK', $2, $3, $4, $5, $6, $7)`,
        [detail.id_sparepart, Number(detail.quantity), `Penerimaan PO ${procurementId}`, req.user.id, procurementId, before, after]
      );
    }

    if (positiveInt(detail.id_asset)) {
      const asset = await client.query(
        'SELECT asset_code, stock, id_ruangan FROM asset WHERE id_asset = $1 FOR UPDATE',
        [detail.id_asset]
      );
      if (!asset.rowCount) throw new Error(`Aset pada detail PO ${detail.id} tidak ditemukan`);
      await client.query(
        'UPDATE asset SET stock = stock + $1, updated_at = NOW() WHERE id_asset = $2',
        [Number(detail.quantity), detail.id_asset]
      );
      await client.query(
        `INSERT INTO asset_movement (id_asset, to_location, movement_type, notes, id_pic, quantity, asset_quantity, id_procurement)
         VALUES ($1, $2, 'RECEIPT', $3, $4, $5, $5, $6)`,
        [detail.id_asset, asset.rows[0].id_ruangan, `Penerimaan PO ${procurementId} (${asset.rows[0].asset_code})`, req.user.id, Number(detail.quantity), procurementId]
      );
    }
  }
}

router.get('/procurement', async (_req, res) => { try { const procurements = await db.query('SELECT * FROM procurement ORDER BY request_date DESC'); const details = await db.query('SELECT * FROM procurement_detail ORDER BY id'); res.json({ data: procurements.rows.map((item) => ({ ...item, details: details.rows.filter((detail) => detail.id_procurement === item.id) })) }); } catch (error) { res.status(500).json({ message: 'Gagal mengambil pengadaan', error: error.message }); } });
router.post('/procurement', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    const { details = [] } = req.body;
    if (!Array.isArray(details) || !validateNonNegative(res, [req.body.total_cost, ...details.flatMap((item) => [item.quantity, item.unit_price])], 'Jumlah atau harga')) return;
    const values = procurementFields.map((field) => req.body[field] ?? (field === 'status' ? 'draft' : field === 'total_cost' ? details.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.unit_price || 0), 0) : null));
    await client.query('BEGIN');
    const procurement = await client.query(`INSERT INTO procurement (${procurementFields.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, values);
    for (const detail of details) {
      await client.query(
        'INSERT INTO procurement_detail (id_procurement, id_asset, id_sparepart, item_name, quantity, unit_price, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [procurement.rows[0].id, detail.id_asset || null, detail.id_sparepart || null, detail.item_name, detail.quantity, detail.unit_price, detail.notes || null]
      );
    }
    if (procurement.rows[0].status === 'received') await recordProcurementReceipt(client, req, procurement.rows[0].id);
    await logAudit(client, req, { action: 'CREATE_PROCUREMENT', detail: `Membuat pengadaan ${procurement.rows[0].po_number}`, entityType: 'procurement', entityId: procurement.rows[0].id });
    await client.query('COMMIT');
    res.status(201).json({ data: procurement.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ message: 'Gagal mencatat pengadaan', error: error.message });
  } finally { client.release(); }
});

router.put('/procurement/:id', adminOnly, async (req, res) => {
  const client = await db.connect();
  try {
    const { details = [] } = req.body;
    if (!Array.isArray(details) || !validateNonNegative(res, [req.body.total_cost, ...details.flatMap((item) => [item.quantity, item.unit_price])], 'Jumlah atau harga')) return;
    if (details.some((item) => !item.item_name?.trim() || !positiveInt(item.quantity))) {
      return res.status(400).json({ message: 'Setiap barang pengadaan harus memiliki nama dan jumlah lebih dari nol' });
    }
    await client.query('BEGIN');
    const previous = await client.query('SELECT * FROM procurement WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!previous.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ message: 'Pengadaan tidak ditemukan' });
    }
    if (previous.rows[0].status === 'received') {
      await client.query('ROLLBACK');
      return res.status(409).json({ message: 'Pengadaan yang sudah diterima dikunci agar stok dan ledger tidak berubah tanpa transaksi koreksi' });
    }
    const values = procurementFields.map((field) => field === 'total_cost'
      ? req.body.total_cost ?? details.reduce((sum, item) => sum + Number(item.quantity || 0) * Number(item.unit_price || 0), 0)
      : req.body[field] ?? null);
    values.push(req.params.id);
    const { rows } = await client.query(`UPDATE procurement SET ${procurementFields.map((field, i) => `${field} = $${i + 1}`).join(', ')}, updated_at = NOW() WHERE id = $${values.length} RETURNING *`, values);
    await client.query('DELETE FROM procurement_detail WHERE id_procurement = $1', [rows[0].id]);
    for (const detail of details) {
      await client.query(
        'INSERT INTO procurement_detail (id_procurement, id_asset, id_sparepart, item_name, quantity, unit_price, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [rows[0].id, detail.id_asset || null, detail.id_sparepart || null, detail.item_name.trim(), Number(detail.quantity), Number(detail.unit_price || 0), detail.notes || null]
      );
    }
    if (rows[0].status === 'received') await recordProcurementReceipt(client, req, rows[0].id);
    await logAudit(client, req, { action: 'UPDATE_PROCUREMENT', detail: `Memperbarui pengadaan ${rows[0].po_number}`, entityType: 'procurement', entityId: rows[0].id });
    await client.query('COMMIT');
    res.json({ data: rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    res.status(500).json({ message: 'Gagal mengubah pengadaan', error: error.message });
  } finally { client.release(); }
});
router.delete('/procurement/:id', adminOnly, async (req, res) => { try { const result = await db.query('DELETE FROM procurement WHERE id = $1 RETURNING id, po_number', [req.params.id]); if (!result.rowCount) return res.status(404).json({ message: 'Pengadaan tidak ditemukan' }); await logAudit(db, req, { action: 'DELETE_PROCUREMENT', detail: `Menghapus pengadaan ${result.rows[0].po_number}`, entityType: 'procurement', entityId: result.rows[0].id }); res.json({ message: 'Pengadaan berhasil dihapus' }); } catch (error) { res.status(500).json({ message: 'Gagal menghapus pengadaan', error: error.message }); } });

module.exports = router;
