/*
 * Resale tracker: data layer that runs entirely on your phone.
 *
 * A SQLite database (sql.js) lives in the browser and is saved to the phone's
 * storage (IndexedDB) after every change. Nothing is sent anywhere.
 *
 * It answers the same requests as the computer version's server
 * (GET /api/items, POST /api/items/12/sell, …), so the screens are unchanged.
 * No buyer or seller details are stored: there are no fields for them, and CSV
 * import drops every column it doesn't recognise.
 */
'use strict';

(function (global) {
  const STATUSES = ['in_stock', 'sold', 'skipped', 'cancelled'];

  class ValidationError extends Error {}
  class NotFound extends Error {}

  /* ==================================================================
     Schema (same as the computer version, so CSV moves between them)
     ================================================================== */

  const MIGRATIONS = [
    `CREATE TABLE items (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at      TEXT NOT NULL,
        source          TEXT NOT NULL DEFAULT 'app',
        link            TEXT,
        brand           TEXT,
        item_type       TEXT,
        size            TEXT,
        condition       TEXT,
        asking_price    REAL,
        status          TEXT NOT NULL CHECK (status IN ('in_stock', 'sold', 'skipped', 'cancelled')),
        decision_date   TEXT,
        decision_reason TEXT,
        buy_price       REAL,
        sold_date       TEXT,
        sale_price      REAL,
        cancelled_date  TEXT,
        cancel_reason   TEXT
     );
     CREATE INDEX idx_items_status ON items(status);`,
    `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
     CREATE TABLE reference_prices (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        source    TEXT NOT NULL,
        brand     TEXT,
        item_type TEXT NOT NULL,
        low       REAL NOT NULL,
        high      REAL NOT NULL,
        currency  TEXT NOT NULL CHECK (currency IN ('SEK', 'USD')),
        note      TEXT,
        added_on  TEXT NOT NULL
     );
     INSERT INTO reference_prices (source, brand, item_type, low, high, currency, note, added_on) VALUES
        ('eBay', 'Apple', 'AirPods Pro 3', 110, 140, 'USD', NULL, '2026-12-20'),
        ('eBay', 'Apple', 'AirPods Pro 2',  60,  95, 'USD', NULL, '2026-12-20'),
        ('eBay', 'Apple', 'AirPods 4 ANC',  50,  70, 'USD', NULL, '2026-12-20'),
        ('eBay', 'Apple', 'AirPods 3',      40,  60, 'USD', NULL, '2026-12-20'),
        ('eBay', 'Apple', 'AirPods Max',   180, 250, 'USD', '1st gen', '2026-12-20');
     ALTER TABLE items ADD COLUMN checklist TEXT;`,
  ];

  let db = null;          // the open sql.js database
  let saveBytes = null;   // function(Uint8Array) → Promise, set by open()

  function all(sql, params = []) {
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }
  const one = (sql, params) => all(sql, params)[0];
  function run(sql, params = []) {
    db.run(sql, params);
    return { changes: db.getRowsModified(), lastId: one('SELECT last_insert_rowid() AS id').id };
  }

  function migrate() {
    const version = one('PRAGMA user_version').user_version;
    MIGRATIONS.slice(version).forEach((sql, i) => {
      db.exec(`BEGIN; ${sql}; PRAGMA user_version = ${version + i + 1}; COMMIT;`);
    });
  }

  // Run a change inside a transaction and save the database to the phone afterwards.
  async function write(fn) {
    db.exec('BEGIN');
    let result;
    try {
      result = fn();
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (saveBytes) await saveBytes(db.export());
    return result;
  }

  /* ==================================================================
     Dates & parsing
     ================================================================== */

  const pad = (n) => String(n).padStart(2, '0');
  const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoDate(new Date());
  const nowStamp = () => { const d = new Date(); return `${isoDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };

  // Profit, margin (on buy price) and days are computed, never stored.
  const itemColumns = () => `
    i.*,
    CASE WHEN i.status = 'sold' THEN i.sale_price - i.buy_price END AS profit,
    CASE WHEN i.status = 'sold' AND i.buy_price > 0
         THEN (i.sale_price - i.buy_price) * 100.0 / i.buy_price END AS margin_pct,
    CASE WHEN i.status = 'sold'
         THEN CAST(julianday(i.sold_date) - julianday(i.decision_date) AS INTEGER) END AS days_to_sell,
    CASE WHEN i.status = 'in_stock'
         THEN CAST(julianday('${today()}') - julianday(i.decision_date) AS INTEGER) END AS days_in_stock`;

  function cleanText(value, maxLen = 500) {
    if (value == null) return null;
    const text = String(value).split(/\s+/).filter(Boolean).join(' ');
    return text.slice(0, maxLen) || null;
  }

  function cleanLink(value) {
    const link = cleanText(value, 1000);
    if (!link) return null;
    if (/^https?:\/\/\S+$/i.test(link)) return link;
    if (!link.includes(' ') && link.includes('.') && !link.includes(':')) return `https://${link}`;
    throw new ValidationError('The link should be a web address (https://…).');
  }

  // Accepts 150, '150', '1 234,50', '1,234.50', '150 kr', '150:-'.
  function parseNumber(value, label) {
    if (value == null || typeof value === 'boolean') return null;
    let number;
    if (typeof value === 'number') {
      number = value;
    } else {
      let text = String(value).trim().replace(/\s*(kr|sek|:-)\s*$/i, '').replace(/[\s\u00a0\u202f]/g, '');
      if (!text) return null;
      if (text.includes(',') && text.includes('.')) {
        text = text.lastIndexOf(',') > text.lastIndexOf('.')
          ? text.replace(/\./g, '').replace(/,/g, '.')
          : text.replace(/,/g, '');
      } else {
        text = text.replace(/,/g, '.');
      }
      number = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
    }
    if (!Number.isFinite(number)) throw new ValidationError(`${label}: '${value}' is not a number.`);
    if (number < 0) throw new ValidationError(`${label} can't be negative.`);
    if (number > 10_000_000) throw new ValidationError(`${label} looks too large.`);
    return Math.round(number * 100) / 100;
  }

  // Returns YYYY-MM-DD. Day comes before month in ambiguous formats (31/12/2025).
  function parseDate(value, label, fallback = null) {
    let text = String(value ?? '').trim();
    if (!text) return fallback;
    text = text.split(/[T ]/)[0];
    let y, m, d, match;
    if ((match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/))) [, y, m, d] = match;
    else if ((match = text.match(/^(\d{4})(\d{2})(\d{2})$/))) [, y, m, d] = match;
    else if ((match = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/))) {
      [, d, m, y] = match;
      if (y.length === 2) y = String(Number(y) < 69 ? 2000 + Number(y) : 1900 + Number(y));
    }
    const date = match ? new Date(Number(y), Number(m) - 1, Number(d)) : null;
    if (!date || date.getMonth() !== Number(m) - 1 || date.getDate() !== Number(d)) {
      throw new ValidationError(`${label}: '${value}' is not a date (use YYYY-MM-DD).`);
    }
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    if (isoDate(date) > isoDate(tomorrow)) throw new ValidationError(`${label} is in the future.`);
    if (date.getFullYear() < 2000) throw new ValidationError(`${label}: '${value}' looks wrong.`);
    return isoDate(date);
  }

  /* ==================================================================
     Item flow
     ================================================================== */

  function getItem(id) {
    const row = one(`SELECT ${itemColumns()} FROM items i WHERE i.id = ?`, [id]);
    if (!row) throw new NotFound();
    return row;
  }

  function createItem(data) {
    const link = cleanLink(data.link);
    const brand = cleanText(data.brand, 100);
    const itemType = cleanText(data.item_type, 100);
    if (!link && !brand) throw new ValidationError('Enter a link or a brand.');
    if (!itemType) throw new ValidationError('Enter an item type.');
    const asking = parseNumber(data.asking_price, 'Asking price');
    if (asking == null) throw new ValidationError('Enter the asking price.');

    let buy = null;
    let status;
    if (data.decision === 'bought') {
      buy = parseNumber(data.buy_price, 'Buy price');
      if (buy == null) throw new ValidationError('Enter the buy price.');
      status = 'in_stock';
    } else if (data.decision === 'skipped') {
      status = 'skipped';
    } else {
      throw new ValidationError('Choose BOUGHT or SKIP.');
    }
    const { lastId } = run(
      `INSERT INTO items (created_at, link, brand, item_type, size, condition, asking_price,
                          status, decision_date, decision_reason, buy_price, checklist)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [nowStamp(), link, brand, itemType, cleanText(data.size, 50), cleanText(data.condition, 50),
        asking, status, parseDate(data.date, 'Date', today()), cleanText(data.reason), buy,
        cleanChecklist(data.checklist)]);
    return getItem(lastId);
  }

  function inStockRow(id) {
    const row = one('SELECT * FROM items WHERE id = ?', [id]);
    if (!row) throw new NotFound();
    if (row.status !== 'in_stock') throw new ValidationError('This item is no longer in stock.');
    return row;
  }

  function sellItem(id, data) {
    const row = inStockRow(id);
    const sale = parseNumber(data.sale_price, 'Sale price');
    if (sale == null) throw new ValidationError('Enter the sale price.');
    const soldOn = parseDate(data.date, 'Date sold', today());
    if (row.decision_date && soldOn < row.decision_date) {
      throw new ValidationError(`Date sold is before the day you bought it (${row.decision_date}).`);
    }
    run("UPDATE items SET status = 'sold', sale_price = ?, sold_date = ? WHERE id = ? AND status = 'in_stock'",
      [sale, soldOn, id]);
    return getItem(id);
  }

  function cancelItem(id, data) {
    const row = inStockRow(id);
    const cancelledOn = parseDate(data.date, 'Date', today());
    if (row.decision_date && cancelledOn < row.decision_date) {
      throw new ValidationError(`Date is before the day you bought it (${row.decision_date}).`);
    }
    run("UPDATE items SET status = 'cancelled', cancelled_date = ?, cancel_reason = ? WHERE id = ? AND status = 'in_stock'",
      [cancelledOn, cleanText(data.reason), id]);
    return getItem(id);
  }

  function listItems(status) {
    let sql = `SELECT ${itemColumns()} FROM items i`;
    const params = [];
    if (status) {
      if (!STATUSES.includes(status)) throw new ValidationError(`Unknown status '${status}'.`);
      sql += ' WHERE i.status = ?';
      params.push(status);
    }
    sql += status === 'in_stock'
      ? ' ORDER BY i.decision_date ASC, i.id ASC'
      : ' ORDER BY COALESCE(i.sold_date, i.cancelled_date, i.decision_date, substr(i.created_at, 1, 10)) DESC, i.id DESC';
    return all(sql, params);
  }

  function statusCounts() {
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of all('SELECT status, COUNT(*) AS n FROM items GROUP BY status')) counts[r.status] = r.n;
    counts.all = STATUSES.reduce((sum, s) => sum + counts[s], 0);
    return counts;
  }

  function suggestions() {
    const out = {};
    for (const col of ['brand', 'item_type', 'size']) {
      out[col] = all(`SELECT ${col} AS v, COUNT(*) AS n FROM items WHERE ${col} IS NOT NULL
                      GROUP BY lower(${col}) ORDER BY n DESC, v LIMIT 200`).map((r) => r.v);
    }
    return out;
  }

  /* ==================================================================
     Rules (settings)
     ================================================================== */

  const SETTINGS = {
    min_margin_pct: [50, 'Minimum target margin', 0, 1000],
    max_buy_divisor: [1.5, 'Max buy divisor', 1, 10],
    low_value_kr: [100, 'Low value limit', 0, 100000],
    stuck_days: [30, 'Days in stock', 1, 365],
    usd_to_sek: [10.5, 'USD to SEK rate', 0.1, 100],
  };

  function getSettings() {
    const values = Object.fromEntries(Object.entries(SETTINGS).map(([k, spec]) => [k, spec[0]]));
    for (const r of all('SELECT key, value FROM settings')) if (r.key in SETTINGS) values[r.key] = Number(r.value);
    values.stuck_days = Math.trunc(values.stuck_days);
    return values;
  }

  function saveSettings(data) {
    const values = getSettings();
    for (const [key, [, label, low, high]] of Object.entries(SETTINGS)) {
      if (!(key in data)) continue;
      const value = parseNumber(data[key], label);
      if (value == null) throw new ValidationError(`Enter a value for ${label.toLowerCase()}.`);
      if (value < low || value > high) throw new ValidationError(`${label} must be between ${low} and ${high}.`);
      values[key] = key === 'stuck_days' ? Math.round(value) : value;
    }
    for (const [k, v] of Object.entries(values)) run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [k, String(v)]);
    return values;
  }

  /* ==================================================================
     Reference prices (sold prices from other sources)
     ================================================================== */

  const listReferences = () => all('SELECT * FROM reference_prices ORDER BY lower(brand), lower(item_type), source');

  function addReference(data) {
    const source = cleanText(data.source, 50);
    const itemType = cleanText(data.item_type, 100);
    if (!source) throw new ValidationError('Enter the source, e.g. eBay.');
    if (!itemType) throw new ValidationError('Enter the item type.');
    const low = parseNumber(data.low, 'Low price');
    const high = parseNumber(data.high, 'High price');
    if (low == null || high == null) throw new ValidationError('Enter both a low and a high price.');
    if (high < low) throw new ValidationError('High price is lower than low price.');
    const currency = String(data.currency || '').toUpperCase();
    if (!['SEK', 'USD'].includes(currency)) throw new ValidationError('Currency must be SEK or USD.');
    const { lastId } = run(
      'INSERT INTO reference_prices (source, brand, item_type, low, high, currency, note, added_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [source, cleanText(data.brand, 100), itemType, low, high, currency, cleanText(data.note, 100), today()]);
    return one('SELECT * FROM reference_prices WHERE id = ?', [lastId]);
  }

  function deleteReference(id) {
    if (run('DELETE FROM reference_prices WHERE id = ?', [id]).changes !== 1) throw new NotFound();
  }

  /* ==================================================================
     Buy check
     ================================================================== */

  const CHECKLIST = [
    ['serial', 'Serial number checked'],
    ['find_my', 'Find My removed'],
    ['battery', 'Battery checked'],
    ['complete', 'Case and both earbuds present'],
  ];
  // Only used to tick "Electronics" for you on the add form; you can untick it.
  const ELECTRONICS_BRANDS = new Set(['apple', 'beats', 'bose', 'sony', 'jbl', 'samsung', 'sennheiser',
    'marshall', 'nintendo', 'google', 'garmin', 'huawei', 'xiaomi', 'oneplus']);
  const ELECTRONICS_WORDS = ['airpods', 'iphone', 'ipad', 'macbook', 'imac', 'headphone', 'hörlur', 'earbud',
    'earphone', 'buds', 'speaker', 'högtalare', 'playstation', 'xbox', 'kindle', 'laptop', 'smartwatch'];

  // 'AirPods Pro 2', 'airpods pro2' and 'Airpods-Pro 2' all become 'airpodspro2'.
  const matchKey = (text) => String(text ?? '').toLowerCase().replace(/[^0-9a-zåäöæøü]+/g, '');

  const looksLikeElectronics = (brand, itemType) => {
    const itemKey = matchKey(itemType);
    return ELECTRONICS_BRANDS.has(matchKey(brand)) || ELECTRONICS_WORDS.some((w) => itemKey.includes(w));
  };

  function cleanChecklist(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { throw new ValidationError('Checklist not understood.'); }
    }
    if (typeof value !== 'object' || Array.isArray(value) || value === null) throw new ValidationError('Checklist not understood.');
    if (!Object.keys(value).length) return null;
    return JSON.stringify(Object.fromEntries(CHECKLIST.map(([key]) => [key, Boolean(value[key])])));
  }

  function median(values) {
    const v = [...values].sort((a, b) => a - b);
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
  }

  /*
   * Expected sale price = median of your own sales of the same brand + type.
   * With none, the midpoint of matching reference prices (and the verdict says so).
   *   max buy = expected / divisor
   *   expected under low-value limit → skip ("low value, probably skip")
   *   asking above max buy           → skip at that price
   *   otherwise                      → buy under max buy
   */
  function buyCheck(brand, itemType, askingPrice) {
    const rules = getSettings();
    const brandKey = matchKey(brand);
    const typeKey = matchKey(itemType);
    let asking = null;
    try { asking = parseNumber(askingPrice, 'Asking price'); } catch { /* still typing */ }
    const result = {
      electronics: looksLikeElectronics(brand, itemType),
      has_brand: Boolean(brandKey), has_type: Boolean(typeKey),
      asking, own: null, references: [], expected: null, basis: null, max_buy: null,
      verdict: 'unknown', low_value: false,
      min_margin_pct: rules.min_margin_pct, max_buy_divisor: rules.max_buy_divisor, low_value_kr: rules.low_value_kr,
    };
    if (!typeKey) return result;

    if (brandKey) {
      const prices = all("SELECT brand, item_type, sale_price FROM items WHERE status = 'sold'")
        .filter((r) => matchKey(r.brand) === brandKey && matchKey(r.item_type) === typeKey)
        .map((r) => r.sale_price);
      if (prices.length) {
        result.own = { count: prices.length, median: median(prices), low: Math.min(...prices), high: Math.max(...prices) };
      }
    }
    for (const ref of listReferences()) {
      const refType = matchKey(ref.item_type);
      const refBrand = matchKey(ref.brand);
      // "AirPods Max 1st gen" still matches a reference for "AirPods Max".
      if (!(typeKey === refType || typeKey.startsWith(refType))) continue;
      if (refBrand && brandKey && refBrand !== brandKey) continue;
      const rate = ref.currency === 'USD' ? rules.usd_to_sek : 1;
      result.references.push({ ...ref, low_sek: ref.low * rate, high_sek: ref.high * rate });
    }

    if (result.own) {
      result.expected = result.own.median;
      result.basis = 'own';
    } else if (result.references.length) {
      const mids = result.references.map((r) => (r.low_sek + r.high_sek) / 2);
      result.expected = mids.reduce((a, b) => a + b, 0) / mids.length;
      result.basis = 'reference';
    }
    if (result.expected != null) {
      result.max_buy = Math.floor(result.expected / rules.max_buy_divisor);
      if (result.expected < rules.low_value_kr) {
        result.low_value = true;
        result.verdict = 'skip';
      } else if (asking != null && asking > result.max_buy) {
        result.verdict = 'skip';
      } else {
        result.verdict = 'buy';
      }
    }
    return result;
  }

  /* ==================================================================
     Stats
     ================================================================== */

  function groupProfit(column) {
    // 'Apple' and 'apple' count as one; the name shown is the spelling you used most.
    return all(`
      SELECT (SELECT s.${column} FROM items s
              WHERE s.status = 'sold' AND lower(COALESCE(s.${column}, '')) = g.key
              GROUP BY s.${column} ORDER BY COUNT(*) DESC, s.${column} LIMIT 1) AS name,
             g.sold, g.profit, g.avg_margin_pct, g.avg_days
      FROM (SELECT lower(COALESCE(${column}, '')) AS key,
                   COUNT(*) AS sold,
                   SUM(sale_price - buy_price) AS profit,
                   AVG(CASE WHEN buy_price > 0 THEN (sale_price - buy_price) * 100.0 / buy_price END) AS avg_margin_pct,
                   AVG(julianday(sold_date) - julianday(decision_date)) AS avg_days
            FROM items WHERE status = 'sold' GROUP BY key) AS g
      ORDER BY g.profit DESC, g.sold DESC, name`);
  }

  function stats() {
    const t = one(`SELECT
        COALESCE(SUM(status = 'sold'), 0) AS sold_count,
        COALESCE(SUM(CASE WHEN status = 'sold' THEN sale_price - buy_price END), 0) AS total_profit,
        AVG(CASE WHEN status = 'sold' AND buy_price > 0 THEN (sale_price - buy_price) * 100.0 / buy_price END) AS avg_margin_pct,
        COALESCE(SUM(status = 'sold' AND buy_price > 0), 0) AS margin_count,
        AVG(CASE WHEN status = 'sold' THEN julianday(sold_date) - julianday(decision_date) END) AS avg_days_to_sell,
        COALESCE(SUM(status = 'sold' AND sold_date IS NOT NULL AND decision_date IS NOT NULL), 0) AS days_count,
        COALESCE(SUM(status = 'in_stock'), 0) AS stock_count,
        COALESCE(SUM(CASE WHEN status = 'in_stock' THEN buy_price END), 0) AS cash_tied_up,
        COALESCE(SUM(status = 'cancelled'), 0) AS cancelled_count,
        COALESCE(SUM(status = 'skipped'), 0) AS skipped_count,
        COALESCE(SUM(status != 'skipped'), 0) AS bought_count
      FROM items`);
    const lookedAt = t.bought_count + t.skipped_count;
    t.cancellation_rate_pct = t.bought_count ? (t.cancelled_count * 100) / t.bought_count : null;
    t.bought_share_pct = lookedAt ? (t.bought_count * 100) / lookedAt : null;
    return {
      ...t,
      by_brand: groupProfit('brand'),
      by_category: groupProfit('item_type'),
      stuck: all(`SELECT ${itemColumns()} FROM items i WHERE i.status = 'in_stock' AND i.decision_date IS NOT NULL
                  ORDER BY i.decision_date ASC, i.id ASC LIMIT 5`),
    };
  }

  /* ==================================================================
     CSV (semicolons, decimal commas, UTF-8 BOM: what Swedish Excel expects)
     ================================================================== */

  const EXPORT_COLUMNS = ['id', 'status', 'link', 'brand', 'item_type', 'size', 'condition', 'asking_price',
    'decision_date', 'decision_reason', 'buy_price', 'sold_date', 'sale_price', 'profit', 'margin_pct',
    'days_to_sell', 'cancelled_date', 'cancel_reason', 'checklist', 'created_at', 'source'];
  const COMPUTED_COLUMNS = new Set(['id', 'profit', 'margin_pct', 'margin', 'days_to_sell', 'days_in_stock', 'created_at', 'source']);
  const IMPORT_ALIASES = {
    status: ['status', 'state'],
    link: ['link', 'url', 'länk'],
    brand: ['brand', 'märke'],
    item_type: ['item_type', 'type', 'item', 'category', 'kategori', 'typ'],
    size: ['size', 'storlek'],
    condition: ['condition', 'skick'],
    asking_price: ['asking_price', 'asking', 'list_price', 'listed_price'],
    decision_date: ['decision_date', 'bought_date', 'buy_date', 'date_bought', 'purchase_date', 'bought_on', 'inköpsdatum', 'köpdatum'],
    decision_reason: ['decision_reason', 'reason'],
    buy_price: ['buy_price', 'bought_price', 'bought_for', 'purchase_price', 'cost', 'inköpspris', 'köppris'],
    sold_date: ['sold_date', 'sale_date', 'date_sold', 'sold_on', 'säljdatum'],
    sale_price: ['sale_price', 'sold_price', 'sold_for', 'selling_price', 'price_sold', 'försäljningspris', 'säljpris'],
    cancelled_date: ['cancelled_date', 'canceled_date', 'cancel_date'],
    cancel_reason: ['cancel_reason', 'cancellation_reason'],
    checklist: ['checklist'],
  };
  const ALIAS_LOOKUP = Object.fromEntries(Object.entries(IMPORT_ALIASES).flatMap(([f, as]) => as.map((a) => [a, f])));
  const STATUS_VALUES = {
    sold: 'sold', såld: 'sold',
    in_stock: 'in_stock', stock: 'in_stock', bought: 'in_stock', köpt: 'in_stock',
    skipped: 'skipped', skip: 'skipped',
    cancelled: 'cancelled', canceled: 'cancelled',
  };

  function csvValue(v) {
    if (v == null) return '';
    if (typeof v === 'number' && !Number.isInteger(v)) {
      const r = Math.round(v * 100) / 100;
      return Number.isInteger(r) ? String(r) : String(r).replace('.', ',');
    }
    const s = String(v);
    return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportCsv() {
    const lines = [EXPORT_COLUMNS.join(';')];
    for (const row of all(`SELECT ${itemColumns()} FROM items i ORDER BY i.id`)) {
      lines.push(EXPORT_COLUMNS.map((c) => csvValue(row[c])).join(';'));
    }
    return `\ufeff${lines.join('\r\n')}\r\n`;
  }

  // RFC 4180 parser: quoted fields, "" escapes, line breaks inside quotes.
  function parseCsv(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
      } else if (ch === '"' && field === '') quoted = true;
      else if (ch === delimiter) { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(field); rows.push(row); row = []; field = '';
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  const normKey = (text) => String(text ?? '').trim().replace(/^\ufeff/, '').toLowerCase()
    .replace(/\((kr|sek)\)|\b(kr|sek)\b/g, '').replace(/[^0-9a-zåäö]+/g, '_').replace(/^_+|_+$/g, '');

  function importRow(rec) {
    const get = (k) => rec[k] ?? '';
    const brand = cleanText(get('brand'), 100);
    const link = cleanLink(get('link'));
    if (!brand && !link) throw new ValidationError('needs a brand or a link');
    let buy = parseNumber(get('buy_price'), 'buy price');
    let sale = parseNumber(get('sale_price'), 'sale price');
    const decidedOn = parseDate(get('decision_date'), 'buy/skip date');
    let soldOn = parseDate(get('sold_date'), 'sold date');
    let cancelledOn = parseDate(get('cancelled_date'), 'cancelled date');

    const rawStatus = normKey(get('status'));
    let status;
    if (rawStatus) {
      status = STATUS_VALUES[rawStatus];
      if (!status) throw new ValidationError(`unknown status '${get('status').trim()}'`);
    } else if (sale != null) status = 'sold';
    else if (cancelledOn) status = 'cancelled';
    else if (buy != null) status = 'in_stock';
    else status = 'skipped';

    if (status !== 'skipped' && buy == null) throw new ValidationError('missing buy price');
    if (status === 'sold') {
      if (sale == null) throw new ValidationError('missing sale price');
      if (decidedOn && soldOn && soldOn < decidedOn) throw new ValidationError('sold date is before buy date');
    } else {
      sale = null; soldOn = null;
    }
    if (status === 'skipped') buy = null;
    const cancelReason = status === 'cancelled' ? cleanText(get('cancel_reason')) : null;
    if (status !== 'cancelled') cancelledOn = null;
    return {
      link, brand, item_type: cleanText(get('item_type'), 100), size: cleanText(get('size'), 50),
      condition: cleanText(get('condition'), 50), asking_price: parseNumber(get('asking_price'), 'asking price'),
      status, decision_date: decidedOn, decision_reason: cleanText(get('decision_reason')), buy_price: buy,
      sold_date: soldOn, sale_price: sale, cancelled_date: cancelledOn, cancel_reason: cancelReason,
      checklist: cleanChecklist(get('checklist')),
    };
  }

  function isDuplicate(item, maxId) {
    return Boolean(one(`SELECT 1 FROM items WHERE id <= ? AND status = ?
        AND lower(brand) IS lower(?) AND lower(item_type) IS lower(?) AND lower(size) IS lower(?) AND link IS ?
        AND buy_price IS ? AND decision_date IS ? AND sale_price IS ? AND sold_date IS ? LIMIT 1`,
      [maxId, item.status, item.brand, item.item_type, item.size, item.link,
        item.buy_price, item.decision_date, item.sale_price, item.sold_date]));
  }

  function importCsv(text, dryRun) {
    if (typeof text !== 'string' || !text.trim()) throw new ValidationError('The file is empty.');
    text = text.replace(/^\ufeff/, '');
    const headerLine = text.split(/\r?\n/)[0];
    const count = (ch) => headerLine.split(ch).length - 1;
    const delimiter = [';', ',', '\t'].reduce((best, d) => (count(d) > count(best) ? d : best), ';');
    const rows = parseCsv(text, delimiter);
    const header = rows[0];

    const mapping = {};
    const columns = [];
    const ignored = [];
    header.forEach((raw, idx) => {
      const key = normKey(raw);
      const field = ALIAS_LOOKUP[key];
      if (field && !Object.values(mapping).includes(field)) {
        mapping[idx] = field;
        columns.push({ header: raw.trim(), field });
      } else if (key && !COMPUTED_COLUMNS.has(key)) {
        ignored.push(raw.trim());
      }
    });
    const fields = new Set(Object.values(mapping));
    if (!fields.has('buy_price') && !fields.has('sale_price')) {
      throw new ValidationError('No buy price or sale price column found. Use the same column names as the export (e.g. buy_price, sale_price).');
    }
    if (!fields.has('brand') && !fields.has('link')) throw new ValidationError('No brand or link column found.');

    const maxId = one('SELECT COALESCE(MAX(id), 0) AS m FROM items').m;
    const ready = [];
    const errors = [];
    let duplicates = 0;
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    rows.slice(1).forEach((row, i) => {
      if (!row.some((cell) => cell.trim())) return;
      const rec = {};
      for (const [idx, field] of Object.entries(mapping)) rec[field] = row[idx] ?? '';
      let item;
      try {
        item = importRow(rec);
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        errors.push(`Row ${i + 2}: ${err.message}`);   // row numbers as a spreadsheet shows them
        return;
      }
      if (isDuplicate(item, maxId)) { duplicates++; return; }
      ready.push(item);
      byStatus[item.status]++;
    });

    if (!dryRun) {
      for (const it of ready) {
        run(`INSERT INTO items (created_at, source, link, brand, item_type, size, condition, asking_price, status,
                                decision_date, decision_reason, buy_price, sold_date, sale_price,
                                cancelled_date, cancel_reason, checklist)
             VALUES (?, 'import', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [nowStamp(), it.link, it.brand, it.item_type, it.size, it.condition, it.asking_price, it.status,
          it.decision_date, it.decision_reason, it.buy_price, it.sold_date, it.sale_price,
          it.cancelled_date, it.cancel_reason, it.checklist]);
      }
    }
    return {
      dry_run: Boolean(dryRun), ready: ready.length, imported: dryRun ? 0 : ready.length, by_status: byStatus,
      duplicates, error_count: errors.length, errors: errors.slice(0, 50), columns, ignored_columns: ignored,
    };
  }

  /* ==================================================================
     Request router: same paths as the computer version's server
     ================================================================== */

  async function handle(method, path, body = {}) {
    const url = new URL(path, 'http://local');
    const q = (name) => url.searchParams.get(name) || '';
    const p = url.pathname;
    try {
      if (method === 'GET') {
        if (p === '/api/items') return { items: listItems(q('status') || null), counts: statusCounts() };
        if (p === '/api/suggestions') return suggestions();
        if (p === '/api/stats') return stats();
        if (p === '/api/settings') return { settings: getSettings(), checklist: CHECKLIST.map(([key, label]) => ({ key, label })) };
        if (p === '/api/check') return buyCheck(q('brand'), q('item_type'), q('asking_price'));
        if (p === '/api/references') return { references: listReferences() };
      } else {
        if (typeof body !== 'object' || body === null) throw new ValidationError('Bad request.');
        if (p === '/api/items') return { item: await write(() => createItem(body)) };
        let m = p.match(/^\/api\/items\/(\d+)\/(sell|cancel)$/);
        if (m) {
          const id = Number(m[1]);
          return { item: await write(() => (m[2] === 'sell' ? sellItem(id, body) : cancelItem(id, body))) };
        }
        if (p === '/api/import') {
          return body.dry_run ? importCsv(body.csv, true) : write(() => importCsv(body.csv, false));
        }
        if (p === '/api/settings') return { settings: await write(() => saveSettings(body)) };
        if (p === '/api/references') return { reference: await write(() => addReference(body)) };
        m = p.match(/^\/api\/references\/(\d+)\/delete$/);
        if (m) { await write(() => deleteReference(Number(m[1]))); return { ok: true }; }
      }
      throw new NotFound();
    } catch (err) {
      if (err instanceof NotFound) throw Object.assign(new Error('Not found.'), { status: 404 });
      if (err instanceof ValidationError) throw Object.assign(new Error(err.message), { status: 400 });
      console.error(err);
      throw Object.assign(new Error('Something went wrong. Your data was not changed.'), { status: 500 });
    }
  }

  /* ==================================================================
     Opening the database (browser: saved in IndexedDB on the phone)
     ================================================================== */

  const IDB_NAME = 'resale-tracker';
  const IDB_STORE = 'files';
  const IDB_KEY = 'database.sqlite';

  function idb(mode, fn) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(IDB_NAME, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(IDB_STORE);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(IDB_STORE, mode);
        const req = fn(tx.objectStore(IDB_STORE));
        tx.oncomplete = () => { open.result.close(); resolve(req.result); };
        tx.onerror = () => { open.result.close(); reject(tx.error); };
      };
    });
  }

  /**
   * open({ SQL, bytes, save }) — used by tests (Node) with an in-memory database.
   * openInBrowser() — loads sql.js, reads the saved database from IndexedDB.
   */
  function open({ SQL, bytes = null, save = null }) {
    db = bytes ? new SQL.Database(bytes) : new SQL.Database();
    saveBytes = save;
    migrate();
  }

  async function openInBrowser() {
    const SQL = await global.initSqlJs({ locateFile: (file) => `vendor/${file}` });
    const bytes = await idb('readonly', (s) => s.get(IDB_KEY));
    open({ SQL, bytes: bytes || null, save: (data) => idb('readwrite', (s) => s.put(data, IDB_KEY)) });
    if (!bytes) await saveBytes(db.export());
    // Ask the browser not to clear this site's storage when space runs low.
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  const Store = { open, openInBrowser, handle, exportCsv: () => exportCsv(), today };
  if (typeof module !== 'undefined' && module.exports) module.exports = Store;
  else global.Store = Store;
})(typeof window !== 'undefined' ? window : globalThis);
