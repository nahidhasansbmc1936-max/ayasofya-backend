const router = require('express').Router();
const { v4: uuidv4 } = require('uuid');
const slugify = require('slugify');
const { getDB } = require('../db/database');
const { adminAuth } = require('../middleware/auth');
const { productUpload } = require('../middleware/upload');
const { paginateQuery } = require('../utils/helpers');
const { saveImages } = require('../utils/imageStore');

function slug(str) { return slugify(str, { lower: true, strict: true }); }

function parseJson(value, fallback) {
  try { const parsed = JSON.parse(value || ''); return parsed ?? fallback; } catch (_) { return fallback; }
}
function parseProduct(row) {
  if (!row) return null;
  const images = parseJson(row.images, []);
  const tags = parseJson(row.tags, []);
  return { ...row, images: Array.isArray(images) ? images : [], tags: Array.isArray(tags) ? tags : [], is_featured: !!row.is_featured, is_bestseller: !!row.is_bestseller, is_new_arrival: !!row.is_new_arrival, is_on_offer: !!row.is_on_offer, is_published: !!row.is_published, manage_stock: !!row.manage_stock };
}

// A product has one category, but collections span several category branches.
// Example: Men's Collection must include Jubba/Panjabi (under Cloth) as well as
// Men's Watch/Shoes (under Watch/Shoes), otherwise the section looks empty.
const COLLECTION_CATEGORY_SLUGS = {
  'mens-collection': ['mens-collection','jubba','panjabi','t-shirt','waistcoat','mens-shirt','mens-pants','mens-kurta','mens-perfume','mens-watch','mens-shoes'],
  'womens-collection': ['womens-collection','abaya','hijab','salat-hijab','womens-three-piece','three-piece','dresses','womens-perfume','womens-watch','womens-shoes'],
};
function categoryIdsForSlug(db, slugValue) {
  const slugs = COLLECTION_CATEGORY_SLUGS[slugValue] || [slugValue];
  const ids = new Set();
  for (const item of slugs) {
    const rows = db.prepare(`
      WITH RECURSIVE tree(id) AS (
        SELECT id FROM categories WHERE slug = ?
        UNION ALL
        SELECT c.id FROM categories c JOIN tree t ON c.parent_id = t.id
      ) SELECT id FROM tree`).all(item);
    rows.forEach(r => ids.add(r.id));
  }
  return [...ids];
}
function validPrice(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function validStock(value, fallback = 0) {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 1000000 ? n : null;
}
function parseTags(value, fallback = []) {
  if (value === undefined) return fallback;
  if (Array.isArray(value)) return value.map(String).map(x => x.trim()).filter(Boolean);
  const parsed = parseJson(value, null);
  if (Array.isArray(parsed)) return parsed.map(String).map(x => x.trim()).filter(Boolean);
  return String(value).split(',').map(x => x.trim()).filter(Boolean);
}

// Public: list products
router.get('/', (req, res) => {
  const db = getDB();
  const { page = 1, limit = 20, category, search, featured, bestseller, new_arrival, offer, min_price, max_price, sort = 'latest', in_stock } = req.query;
  const { offset, limit: lim } = paginateQuery(page, limit);
  let where = ['p.is_published = 1', 'p.deleted_at IS NULL'];
  const params = [];
  if (category) {
    const allCatIds = categoryIdsForSlug(db, category);
    if (allCatIds.length) {
      where.push(`p.category_id IN (${allCatIds.map(() => '?').join(',')})`);
      params.push(...allCatIds);
    } else {
      where.push('1 = 0'); // unknown category: empty result, not every product
    }
  }
  if (search) { where.push(`(p.name LIKE ? OR p.description LIKE ? OR p.sku LIKE ?)`); const s = `%${search}%`; params.push(s, s, s); }
  if (featured === '1') where.push('p.is_featured = 1');
  if (bestseller === '1') where.push('p.is_bestseller = 1');
  if (new_arrival === '1') where.push('p.is_new_arrival = 1');
  if (offer === '1') where.push('p.is_on_offer = 1');
  if (in_stock === '1') where.push('p.stock_status = "in_stock"');
  if (min_price) { where.push('COALESCE(p.sale_price, p.regular_price) >= ?'); params.push(parseFloat(min_price)); }
  if (max_price) { where.push('COALESCE(p.sale_price, p.regular_price) <= ?'); params.push(parseFloat(max_price)); }
  const whereStr = `WHERE ${where.join(' AND ')}`;
  const orderMap = { latest: 'p.created_at DESC', price_asc: 'COALESCE(p.sale_price, p.regular_price) ASC', price_desc: 'COALESCE(p.sale_price, p.regular_price) DESC', bestselling: 'p.sold_count DESC', top_rated: 'p.rating_avg DESC' };
  const orderBy = orderMap[sort] || 'p.created_at DESC';
  const total = db.prepare(`SELECT COUNT(*) as cnt FROM products p ${whereStr}`).get(...params).cnt;
  const rows = db.prepare(`SELECT p.*, c.name as category_name, c.slug as category_slug FROM products p LEFT JOIN categories c ON p.category_id = c.id ${whereStr} ORDER BY ${orderBy} LIMIT ? OFFSET ?`).all(...params, lim, offset);
  res.json({ products: rows.map(parseProduct), total, page: parseInt(page), pages: Math.ceil(total / lim) });
});

// Public: single product by slug
router.get('/:slug', (req, res) => {
  const db = getDB();
  const row = db.prepare(`SELECT p.*, c.name as category_name, c.slug as category_slug FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.slug = ? AND p.is_published = 1 AND p.deleted_at IS NULL`).get(req.params.slug);
  if (!row) return res.status(404).json({ error: 'Product not found' });
  const product = parseProduct(row);
  const variations = db.prepare('SELECT * FROM product_variations WHERE product_id = ? AND is_active = 1').all(row.id).map(v => ({ ...v, attributes: JSON.parse(v.attributes || '{}') }));
  const reviews = db.prepare('SELECT * FROM reviews WHERE product_id = ? AND is_approved = 1 ORDER BY created_at DESC LIMIT 10').all(row.id);
  const related = db.prepare(`SELECT p.*, c.name as category_name FROM products p LEFT JOIN categories c ON p.category_id = c.id WHERE p.category_id = ? AND p.id != ? AND p.is_published = 1 AND p.deleted_at IS NULL LIMIT 8`).all(row.category_id, row.id).map(parseProduct);
  res.json({ product, variations, reviews, related });
});

// Admin: get all products
router.get('/admin/all', adminAuth, (req, res) => {
  const db = getDB();
  const { page = 1, limit = 20, search, category, status } = req.query;
  const { offset, limit: lim } = paginateQuery(page, limit);
  let where = ['p.deleted_at IS NULL']; const params = [];
  if (search) { where.push(`(p.name LIKE ? OR p.sku LIKE ?)`); const s = `%${search}%`; params.push(s, s); }
  if (category) { where.push('p.category_id = ?'); params.push(category); }
  if (status === 'published') where.push('p.is_published = 1');
  else if (status === 'draft') where.push('p.is_published = 0');
  else if (status === 'out_of_stock') where.push('p.stock_status = "out_of_stock"');
  const whereStr = `WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) as cnt FROM products p ${whereStr}`).get(...params).cnt;
  const rows = db.prepare(`SELECT p.*, c.name as category_name FROM products p LEFT JOIN categories c ON p.category_id = c.id ${whereStr} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`).all(...params, lim, offset);
  res.json({ products: rows.map(parseProduct), total, page: parseInt(page), pages: Math.ceil(total / lim) });
});

// Admin: create product
router.post('/admin', adminAuth, productUpload.array('images', 10), async (req, res, next) => {
  try {
    const db = getDB();
    const body = req.body;
    const name = String(body.name || '').trim();
    const regular_price = validPrice(body.regular_price);
    const sale_price = body.sale_price ? validPrice(body.sale_price) : null;
    const stock = validStock(body.stock_quantity, 0);
    if (!name || !regular_price) return res.status(400).json({ error: 'Product name and a valid price are required' });
    if (body.sale_price && (!sale_price || sale_price >= regular_price)) return res.status(400).json({ error: 'Sale price must be lower than regular price' });
    if (stock === null) return res.status(400).json({ error: 'Stock must be a whole number of 0 or more' });
    if (body.category_id && !db.prepare('SELECT id FROM categories WHERE id = ?').get(body.category_id)) {
      return res.status(400).json({ error: 'Selected category was not found' });
    }
    const id = uuidv4();
    const productSlug = `${slug(name) || 'product'}-${id.substring(0, 6)}`;
    const discount = sale_price ? Math.round(((regular_price - sale_price) / regular_price) * 100) : 0;
    const images = await saveImages(db, req.files, 'products');
    db.prepare(`INSERT INTO products (id,name,slug,sku,description,short_description,category_id,brand_id,regular_price,sale_price,discount_percent,stock_quantity,stock_status,manage_stock,images,tags,is_featured,is_bestseller,is_new_arrival,is_on_offer,is_published,specifications,delivery_info,return_policy,meta_title,meta_description) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, name, productSlug, body.sku || null, body.description || null, body.short_description || null, body.category_id || null, body.brand_id || null, regular_price, sale_price, discount, stock, stock > 0 ? 'in_stock' : 'out_of_stock', body.manage_stock === 'false' ? 0 : 1, JSON.stringify(images), JSON.stringify(parseTags(body.tags)), body.is_featured === 'true' ? 1 : 0, body.is_bestseller === 'true' ? 1 : 0, body.is_new_arrival === 'true' ? 1 : 0, body.is_on_offer === 'true' || !!sale_price ? 1 : 0, body.is_published === 'false' ? 0 : 1, body.specifications || null, body.delivery_info || null, body.return_policy || null, body.meta_title || null, body.meta_description || null);
    res.status(201).json({ message: 'Product created', id, images });
  } catch (err) { next(err); }
});

// Admin: update product
router.put('/admin/:id', adminAuth, productUpload.array('images', 10), async (req, res, next) => {
  try {
    const db = getDB();
    const existing = db.prepare('SELECT * FROM products WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Product not found' });
    const body = req.body;
    const name = body.name === undefined ? existing.name : String(body.name).trim();
    const regular_price = body.regular_price === undefined ? existing.regular_price : validPrice(body.regular_price);
    const sale_price = body.sale_price === undefined ? existing.sale_price : (body.sale_price ? validPrice(body.sale_price) : null);
    const stock = validStock(body.stock_quantity, existing.stock_quantity);
    if (!name || !regular_price) return res.status(400).json({ error: 'Product name and a valid price are required' });
    if (sale_price && sale_price >= regular_price) return res.status(400).json({ error: 'Sale price must be lower than regular price' });
    if (stock === null) return res.status(400).json({ error: 'Stock must be a whole number of 0 or more' });
    if (body.category_id && !db.prepare('SELECT id FROM categories WHERE id = ?').get(body.category_id)) {
      return res.status(400).json({ error: 'Selected category was not found' });
    }

    // The admin form sends existing_images in display order: first = main photo.
    // Only URLs already attached to this product are accepted.
    const currentImages = parseJson(existing.images, []);
    let keptImages = Array.isArray(currentImages) ? currentImages : [];
    if (body.existing_images !== undefined) {
      const requested = parseJson(body.existing_images, []);
      if (Array.isArray(requested)) keptImages = requested.filter(img => keptImages.includes(img));
    }
    if (body.remove_images) {
      const toRemove = Array.isArray(body.remove_images) ? body.remove_images : [body.remove_images];
      keptImages = keptImages.filter(img => !toRemove.includes(img));
    }
    const newImages = await saveImages(db, req.files, 'products');
    const allImages = [...keptImages, ...newImages].slice(0, 10);
    const discount = sale_price ? Math.round(((regular_price - sale_price) / regular_price) * 100) : 0;
    const pick = (key) => body[key] === undefined ? existing[key] : (body[key] || null);
    const flag = (key) => body[key] === 'true' ? 1 : (body[key] === 'false' ? 0 : existing[key]);
    db.prepare(`UPDATE products SET name=?,sku=?,description=?,short_description=?,category_id=?,regular_price=?,sale_price=?,discount_percent=?,stock_quantity=?,stock_status=?,images=?,tags=?,is_featured=?,is_bestseller=?,is_new_arrival=?,is_on_offer=?,is_published=?,specifications=?,delivery_info=?,return_policy=?,meta_title=?,meta_description=?,updated_at=datetime('now') WHERE id=?`).run(
      name, pick('sku'), pick('description'), pick('short_description'),
      body.category_id === undefined ? existing.category_id : (body.category_id || null),
      regular_price, sale_price, discount, stock, stock > 0 ? 'in_stock' : 'out_of_stock',
      JSON.stringify(allImages), JSON.stringify(parseTags(body.tags, parseJson(existing.tags, []))),
      flag('is_featured'), flag('is_bestseller'), flag('is_new_arrival'),
      body.is_on_offer === undefined ? (sale_price ? 1 : existing.is_on_offer) : flag('is_on_offer'),
      flag('is_published'), pick('specifications'), pick('delivery_info'), pick('return_policy'),
      pick('meta_title'), pick('meta_description'), req.params.id);
    res.json({ message: 'Product updated', images: allImages });
  } catch (err) { next(err); }
});

router.delete('/admin/:id', adminAuth, (req, res) => {
  const db = getDB();
  db.prepare("UPDATE products SET deleted_at=datetime('now'), is_published=0 WHERE id = ?").run(req.params.id);
  res.json({ message: 'Product deleted' });
});

// Variations
router.get('/admin/:id/variations', adminAuth, (req, res) => {
  const db = getDB();
  const variations = db.prepare('SELECT * FROM product_variations WHERE product_id = ?').all(req.params.id).map(v => ({ ...v, attributes: JSON.parse(v.attributes || '{}') }));
  res.json({ variations });
});

router.post('/admin/:id/variations', adminAuth, (req, res) => {
  const db = getDB();
  const { attributes, regular_price, sale_price, stock_quantity, sku, image } = req.body;
  const id = uuidv4();
  db.prepare(`INSERT INTO product_variations (id,product_id,sku,attributes,regular_price,sale_price,stock_quantity,image) VALUES (?,?,?,?,?,?,?,?)`).run(id, req.params.id, sku || null, JSON.stringify(attributes || {}), regular_price || null, sale_price || null, parseInt(stock_quantity) || 0, image || null);
  res.status(201).json({ message: 'Variation added', id });
});

router.put('/admin/:id/variations/:varId', adminAuth, (req, res) => {
  const db = getDB();
  const { attributes, regular_price, sale_price, stock_quantity, sku, image, is_active } = req.body;
  db.prepare(`UPDATE product_variations SET sku=?,attributes=?,regular_price=?,sale_price=?,stock_quantity=?,image=?,is_active=? WHERE id=? AND product_id=?`).run(sku || null, JSON.stringify(attributes || {}), regular_price || null, sale_price || null, parseInt(stock_quantity) || 0, image || null, is_active === false ? 0 : 1, req.params.varId, req.params.id);
  res.json({ message: 'Variation updated' });
});

router.delete('/admin/:id/variations/:varId', adminAuth, (req, res) => {
  const db = getDB();
  db.prepare('DELETE FROM product_variations WHERE id = ? AND product_id = ?').run(req.params.varId, req.params.id);
  res.json({ message: 'Variation deleted' });
});

module.exports = router;
