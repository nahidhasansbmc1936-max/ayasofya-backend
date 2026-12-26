const { v4: uuidv4 } = require('uuid');
let sharp = null;
try { sharp = require('sharp'); } catch (_) { sharp = null; }

async function normalizeImage(file) {
  if (!file || !file.buffer) throw new Error('Image file is missing');
  if (file.mimetype === 'image/gif') {
    return { buffer: file.buffer, mimetype: 'image/gif', filename: file.originalname || 'image.gif' };
  }
  if (!sharp) throw new Error('Image processor is not available');
  try {
    const buffer = await sharp(file.buffer)
      .rotate()
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
    const base = String(file.originalname || 'image').replace(/\.[^.]+$/, '');
    return { buffer, mimetype: 'image/webp', filename: `${base}.webp` };
  } catch (_) {
    throw new Error('Invalid image file');
  }
}

async function saveImages(db, files, folder = 'products') {
  const urls = [];
  const insert = db.prepare(
    `INSERT INTO media (id,filename,original_name,mimetype,size,url,data,folder)
     VALUES (?,?,?,?,?,?,?,?)`
  );
  for (const file of files || []) {
    const image = await normalizeImage(file);
    const id = uuidv4();
    const url = `/api/media/img/${id}`;
    insert.run(id, image.filename, file.originalname || image.filename, image.mimetype,
      image.buffer.length, url, image.buffer.toString('base64'), folder);
    urls.push(url);
  }
  return urls;
}

module.exports = { normalizeImage, saveImages };
