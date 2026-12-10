import crypto from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import { config } from './config.js';
import { run, now } from './db.js';

const BLOCKED = /\.(exe|bat|cmd|com|scr|js|vbs|ps1|msi|jar|sh|html?)$/i;

export const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(config.dataDir, 'uploads'),
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, cb) => cb(null, !BLOCKED.test(file.originalname)),
});

export function saveUploads(files, ticketId, commentId = null) {
  for (const f of files || []) {
    run(`INSERT INTO attachments (ticket_id, comment_id, filename, stored_name, mime, size, created_at)
         VALUES (?,?,?,?,?,?,?)`, ticketId, commentId, f.originalname.slice(0, 200), f.filename, f.mimetype, f.size, now());
  }
}
