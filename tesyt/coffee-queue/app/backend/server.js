// Backend API ของ Coffee Queue (Node.js + Express 5: error ใน async route ส่งไปที่ error handler ให้เอง)
// ค่าเชื่อมต่อ DB อ่านจาก environment variable: PGHOST, PGUSER, PGPASSWORD, PGDATABASE
// PIN ของพนักงานอ่านจาก STAFF_PIN
const express = require('express');
const os = require('os');
const { Pool } = require('pg');
const QRCode = require('qrcode');
const generatePayload = require('promptpay-qr');

const app = express();
const db = new Pool();
db.on('error', (e) => console.error('db connection error:', e.message));
const PIN = process.env.STAFF_PIN || '1234';
const STATUSES = ['waiting', 'making', 'ready', 'done'];   // รอคิว -> กำลังทำ -> พร้อมรับ -> รับแล้ว
const MAX_QTY = 20;
// PromptPay ID ของร้าน: เบอร์โทร (0812345678) หรือเลขบัตรประชาชน 13 หลัก
// ถ้าไม่ตั้ง PROMPTPAY_ID จะยังใช้ QR เดโมเหมือนเดิม (สแกนจ่ายเงินไม่ได้)
const PROMPTPAY_ID = (process.env.PROMPTPAY_ID || '').trim();
const MAX_SLIP = 2500000;   // ขนาดสลิป (ตัวอักษร base64) สูงสุด ประมาณ 1.8 MB

app.use(express.json({ limit: '3mb' }));   // สลิปแนบมาเป็นรูป base64 จึงต้องรับ body ใหญ่กว่าปกติ
// รันโดยไม่ใช้ Docker/nginx: ตั้ง STATIC_DIR ให้ชี้โฟลเดอร์หน้าเว็บ แล้วเปิดที่ http://localhost:3000
// (ถ้าไม่ตั้ง ไม่มีผลอะไร ใน Docker หน้าเว็บยังเสิร์ฟโดย nginx เหมือนเดิม)
if (process.env.STATIC_DIR) app.use(express.static(process.env.STATIC_DIR));

// ใส่ชื่อ pod/container ไว้ใน header ทุก response เพื่อดูว่า Load Balance กระจายจริง
app.use((req, res, next) => { res.set('X-Served-By', os.hostname()); next(); });

// ---------- ตัวช่วย ----------
const queueNo = (id) => 'A' + String(id).padStart(3, '0');           // 15 -> "A015"
const idOf = (q) => {                                                  // "A015" หรือ "15" -> 15
  const n = parseInt(String(q).replace(/\D/g, ''), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// อ่านออร์เดอร์พร้อมรายการเครื่องดื่ม แล้วจัดรูปแบบให้หน้าเว็บใช้ได้ทันที
async function loadOrders(whereSql, params) {
  const { rows } = await db.query(
    `SELECT o.id, o.customer_name, o.status, o.created_at,
            o.payment_status, (o.slip IS NOT NULL) AS has_slip, o.call_count,
            i.temp, i.quantity, m.name AS drink, m.price
       FROM orders o
       JOIN order_items i ON i.order_id = o.id
       JOIN menu_items m  ON m.id = i.menu_item_id
      ${whereSql}
      ORDER BY o.id, i.id`, params);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.id)) {
      map.set(r.id, { id: r.id, queue: queueNo(r.id), name: r.customer_name,
                      status: r.status, payment: r.payment_status, hasSlip: r.has_slip, calls: r.call_count,
                      created_at: r.created_at, items: [], total: 0 });
    }
    const o = map.get(r.id);
    o.items.push({ drink: r.drink, temp: r.temp, quantity: r.quantity });
    o.total += r.price * r.quantity;
  }
  return [...map.values()];
}

// ---------- Health check (ให้ Kubernetes ใช้) ----------
let dbReady = false;
app.get('/healthz', (req, res) => res.send('ok'));                     // แอปยังทำงานอยู่
app.get('/readyz', async (req, res) => {                               // ต่อ DB ได้ไหม
  if (!dbReady) return res.status(503).send('db not ready');
  try { await db.query('SELECT 1'); res.send('ready'); }
  catch { res.status(503).send('db not ready'); }
});

// ---------- API ฝั่งลูกค้า ----------
app.get('/api/whoami', (req, res) => res.json({ servedBy: os.hostname() }));

// เมนูทั้งหมด
app.get('/api/menu', async (req, res) => {
  const { rows } = await db.query('SELECT id, name, price FROM menu_items ORDER BY id');
  res.json(rows);
});

// สั่งเครื่องดื่ม: { name, items: [{ drink, temp, quantity }] } -> ได้เลขคิว
app.post('/api/orders', async (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 40);
  const items = Array.isArray((req.body || {}).items) ? req.body.items : [];
  if (!name) return res.status(400).json({ error: 'Enter your name so the barista can call you.' });
  if (!items.length) return res.status(400).json({ error: 'Pick at least one drink.' });

  const { rows: menu } = await db.query('SELECT id, name FROM menu_items');
  const byName = new Map(menu.map((m) => [m.name, m.id]));
  const clean = [];
  for (const it of items) {
    const menuId = byName.get(String(it.drink));
    if (!menuId) return res.status(400).json({ error: 'Unknown drink: ' + it.drink });
    clean.push({ menuId, temp: it.temp === 'iced' ? 'iced' : 'hot',
                 qty: Math.min(MAX_QTY, Math.max(1, parseInt(it.quantity, 10) || 1)) });
  }

  // บันทึกออร์เดอร์และทุกรายการใน transaction เดียว (สำเร็จทั้งหมดหรือไม่บันทึกเลย)
  const client = await db.connect();
  let orderId;
  try {
    await client.query('BEGIN');
    const r = await client.query('INSERT INTO orders (customer_name) VALUES ($1) RETURNING id', [name]);
    orderId = r.rows[0].id;
    for (const c of clean) {
      await client.query(
        'INSERT INTO order_items (order_id, menu_item_id, temp, quantity) VALUES ($1, $2, $3, $4)',
        [orderId, c.menuId, c.temp, c.qty]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
  const [order] = await loadOrders('WHERE o.id = $1', [orderId]);
  console.log('ออเดอร์ใหม่', order.queue, order.name, '฿' + order.total);
  res.status(201).json(order);
});

// ดูสถานะคิว: /api/orders/A015 หรือ /api/orders/15
app.get('/api/orders/:q', async (req, res) => {
  const id = idOf(req.params.q);
  const [order] = id ? await loadOrders('WHERE o.id = $1', [id]) : [];
  if (!order) return res.status(404).json({ error: 'Queue number not found' });
  res.json(order);
});

// บอกหน้าเว็บว่า QR เป็นของจริงหรือเดโม (ไม่ส่งเลข PromptPay ออกไป)
app.get('/api/config', (req, res) => res.json({ promptpay: !!PROMPTPAY_ID }));

// QR สำหรับจ่ายเงิน ได้เป็นรูป SVG ใช้กับ <img src> ได้เลย
// ตั้ง PROMPTPAY_ID แล้ว = QR PromptPay จริงพร้อมยอดเงินของออร์เดอร์ (ยอดคำนวณจากราคาใน DB)
app.get('/api/orders/:q/qr', async (req, res) => {
  const id = idOf(req.params.q);
  const [order] = id ? await loadOrders('WHERE o.id = $1', [id]) : [];
  if (!order) return res.status(404).json({ error: 'Queue number not found' });
  const text = PROMPTPAY_ID
    ? generatePayload(PROMPTPAY_ID, { amount: order.total })
    : `DEMO-PROMPTPAY|${order.queue}|${order.total}.00`;
  const svg = await QRCode.toString(text,
    { type: 'svg', margin: 1, color: { dark: '#123D2F', light: '#FFFFFF' } });
  res.type('image/svg+xml').set('Cache-Control', 'no-store').send(svg);
});

// ลูกค้าแนบสลิป: { slip: "data:image/jpeg;base64,..." } -> สถานะจ่ายเงินเป็น "slip" (รอพนักงานตรวจ)
app.post('/api/orders/:q/slip', async (req, res) => {
  const id = idOf(req.params.q);
  const slip = String((req.body || {}).slip || '');
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(slip))
    return res.status(400).json({ error: 'Attach the slip as a PNG, JPG or WebP image.' });
  if (slip.length > MAX_SLIP) return res.status(413).json({ error: 'The slip image is too large. Try a smaller one.' });
  const r = await db.query("UPDATE orders SET slip = $1, payment_status = 'slip' WHERE id = $2 AND payment_status <> 'paid'", [slip, id]);
  if (!r.rowCount) {
    const e = await db.query('SELECT 1 FROM orders WHERE id = $1', [id]);
    return e.rowCount ? res.status(409).json({ error: 'This order is already paid.' })
                      : res.status(404).json({ error: 'Queue number not found' });
  }
  res.json({ ok: true, queue: queueNo(id), payment: 'slip' });
});

// ---------- API ฝั่งร้าน (ต้องส่ง PIN ใน header X-Staff-PIN) ----------
const staffOnly = (req, res, next) =>
  req.get('X-Staff-PIN') === PIN ? next() : res.status(401).json({ error: 'Wrong PIN. Please try again.' });

// ออร์เดอร์ 100 รายการล่าสุด (หน้าร้านแยกแท็บตามสถานะเอง)
app.get('/api/staff/orders', staffOnly, async (req, res) => {
  res.json(await loadOrders('WHERE o.id IN (SELECT id FROM orders ORDER BY id DESC LIMIT 100)', []));
});

// ดูรูปสลิปของออร์เดอร์ -> { slip: "data:image/..." }
app.get('/api/staff/orders/:q/slip', staffOnly, async (req, res) => {
  const id = idOf(req.params.q);
  const { rows } = await db.query('SELECT slip FROM orders WHERE id = $1', [id]);
  if (!rows.length || !rows[0].slip) return res.status(404).json({ error: 'No slip for this order' });
  res.json({ slip: rows[0].slip });
});

// ยืนยันว่าจ่ายแล้ว หรือปฏิเสธสลิป: { payment: "paid" } หรือ { payment: "unpaid" } (ปฏิเสธ = ล้างสลิปให้แนบใหม่)
app.patch('/api/orders/:q/payment', staffOnly, async (req, res) => {
  const id = idOf(req.params.q);
  const payment = (req.body || {}).payment;
  if (payment !== 'paid' && payment !== 'unpaid') return res.status(400).json({ error: 'Invalid payment' });
  const r = payment === 'paid'
    ? await db.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [id])
    : await db.query("UPDATE orders SET payment_status = 'unpaid', slip = NULL WHERE id = $1 AND payment_status <> 'paid'", [id]);
  if (!r.rowCount) {
    const e = await db.query('SELECT 1 FROM orders WHERE id = $1', [id]);
    return e.rowCount ? res.status(409).json({ error: 'This order is already paid.' })
                      : res.status(404).json({ error: 'Queue number not found' });
  }
  res.json({ ok: true, queue: queueNo(id), payment });
});

// เปลี่ยนสถานะ: { status: "making" } (ต้องยืนยันการจ่ายเงินก่อน ถึงจะเริ่มทำได้)
app.patch('/api/orders/:q/status', staffOnly, async (req, res) => {
  const id = idOf(req.params.q);
  const status = (req.body || {}).status;
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' });
  const r = await db.query("UPDATE orders SET status = $1::text WHERE id = $2 AND (payment_status = 'paid' OR $1::text = 'waiting')", [status, id]);
  if (!r.rowCount) {
    const e = await db.query('SELECT 1 FROM orders WHERE id = $1', [id]);
    return e.rowCount ? res.status(409).json({ error: 'Confirm the payment first.' })
                      : res.status(404).json({ error: 'Queue number not found' });
  }
  res.json({ ok: true, queue: queueNo(id), status });
});

// เรียกลูกค้าซ้ำ (ตอนสถานะ ready): นับจำนวนครั้ง หน้าลูกค้าเห็นตัวเลขเพิ่มแล้วจะเด้งเตือนอีกรอบ
app.post('/api/orders/:q/call', staffOnly, async (req, res) => {
  const id = idOf(req.params.q);
  const r = await db.query("UPDATE orders SET call_count = call_count + 1 WHERE id = $1 AND status = 'ready' RETURNING call_count", [id]);
  if (!r.rowCount) {
    const e = await db.query('SELECT 1 FROM orders WHERE id = $1', [id]);
    return e.rowCount ? res.status(409).json({ error: 'The drink is not ready yet.' })
                      : res.status(404).json({ error: 'Queue number not found' });
  }
  res.json({ ok: true, queue: queueNo(id), calls: r.rows[0].call_count });
});

// error ที่ไม่ได้คาดไว้ เช่น DB หลุดกลางคัน
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ---------- สร้างตารางและเมนูตัวอย่างตอนเริ่ม ----------
async function initDb() {
  await db.query(`CREATE TABLE IF NOT EXISTS menu_items (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, price INT NOT NULL)`);
  await db.query(`CREATE TABLE IF NOT EXISTS orders (
    id SERIAL PRIMARY KEY, customer_name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting', created_at TIMESTAMP DEFAULT now(),
    payment_status TEXT NOT NULL DEFAULT 'unpaid', slip TEXT)`);
  // ฐานข้อมูลเดิมที่ยังไม่มีคอลัมน์: เติมให้ (แถวเก่าเป็น paid) แล้วออร์เดอร์ใหม่ค่อยเริ่มที่ unpaid
  await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'paid'`);
  await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS slip TEXT`);
  await db.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS call_count INT NOT NULL DEFAULT 0`);
  await db.query(`ALTER TABLE orders ALTER COLUMN payment_status SET DEFAULT 'unpaid'`);
  await db.query(`CREATE TABLE IF NOT EXISTS order_items (
    id SERIAL PRIMARY KEY,
    order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    menu_item_id INT NOT NULL REFERENCES menu_items(id),
    temp TEXT NOT NULL, quantity INT NOT NULL)`);
  const { rows } = await db.query('SELECT COUNT(*)::int AS n FROM menu_items');
  if (rows[0].n === 0) {
    await db.query(`INSERT INTO menu_items (name, price) VALUES
      ('Latte', 60), ('Americano', 50), ('Cappuccino', 60), ('Mocha', 65),
      ('Thai Tea', 45), ('Green Tea Latte', 55), ('Cocoa', 50), ('Chocolate', 55)`);
  }
}

// เปิดรับ request ทันที แล้วค่อยเตรียม DB อยู่เบื้องหลัง
// ระหว่างนี้ /healthz ตอบ ok แต่ /readyz ตอบ 503 จน DB พร้อม (Kubernetes จะยังไม่ส่ง traffic มา)
app.listen(3000, () => console.log('Backend พร้อมที่พอร์ต 3000'));
(async function waitForDb() {
  for (;;) {
    try { await initDb(); dbReady = true; console.log('Database พร้อมแล้ว'); break; }
    catch (e) { console.log('รอ database...', e.message); await new Promise((r) => setTimeout(r, 2000)); }
  }
})();
