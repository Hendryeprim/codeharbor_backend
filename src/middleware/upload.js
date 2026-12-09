import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { config } from '../config/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Storage directories
export const PUBLIC_UPLOADS_DIR = path.resolve(__dirname, '../../storage/uploads/images');
export const CHAT_UPLOADS_DIR = path.resolve(__dirname, '../../storage/uploads/chat');
export const PRIVATE_STORAGE_DIR = path.resolve(__dirname, '../../storage/private/projects');

// Ensure directories exist
fs.mkdirSync(PUBLIC_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(CHAT_UPLOADS_DIR, { recursive: true });
fs.mkdirSync(PRIVATE_STORAGE_DIR, { recursive: true });

// Image storage configuration (Public)
const imageStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, PUBLIC_UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const sanitizedBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `img_${sanitizedBase}_${uniqueSuffix}${ext}`);
  },
});

// Private ZIP/project file storage configuration (Strictly Private)
const privateFileStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, PRIVATE_STORAGE_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const sanitizedBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `pkg_${sanitizedBase}_${uniqueSuffix}${ext}`);
  },
});

const imageFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase().replace('.', '');
  const isImageExt = /^(jpe?g|png|webp|svg|gif|jfif|bmp|ico|avif|tiff|heic)$/i.test(ext);
  const isImageMime = (file.mimetype || '').toLowerCase().startsWith('image/') || file.mimetype === 'application/octet-stream';

  if (isImageExt || isImageMime) {
    return cb(null, true);
  }
  cb(new Error('Invalid image format. Supported formats: JPG, PNG, WEBP, SVG, GIF, BMP, ICO, AVIF.'));
};

const zipFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  const allowedExts = ['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.bz2', '.xz'];
  const mime = (file.mimetype || '').toLowerCase();
  const isArchiveMime =
    mime.includes('zip') ||
    mime.includes('compressed') ||
    mime.includes('archive') ||
    mime.includes('tar') ||
    mime.includes('octet-stream');

  if (allowedExts.includes(ext) || isArchiveMime) {
    return cb(null, true);
  }
  cb(new Error('Invalid project file format. Supported archive formats: .zip, .tar, .gz, .7z, .rar.'));
};

export const uploadImage = multer({
  storage: imageStorage,
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB limit for images
  fileFilter: imageFilter,
});

export const uploadProjectArchive = multer({
  storage: privateFileStorage,
  limits: { fileSize: config.maxUploadSize || 1024 * 1024 * 1024 }, // 1GB archive limit
  fileFilter: zipFilter,
});

const chatMediaStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, CHAT_UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    const sanitizedBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `chat_${sanitizedBase}_${uniqueSuffix}${ext}`);
  },
});

const chatMediaFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase().replace('.', '');
  const allowedExt = /^(jpe?g|png|webp|svg|gif|jfif|bmp|avif|heic|mp4|webm|mov|avi|mkv|m4v|pdf|doc|docx|xls|xlsx|csv|ppt|pptx|txt|md|zip|rar|7z)$/i;
  const mime = (file.mimetype || '').toLowerCase();
  const allowedMime =
    mime.startsWith('image/') ||
    mime.startsWith('video/') ||
    mime === 'application/pdf' ||
    mime.includes('word') ||
    mime.includes('excel') ||
    mime.includes('spreadsheet') ||
    mime.includes('powerpoint') ||
    mime.includes('presentation') ||
    mime.includes('text/') ||
    mime.includes('zip') ||
    mime === 'application/octet-stream';

  if (allowedExt.test(ext) || allowedMime) {
    return cb(null, true);
  }
  cb(new Error('Unsupported file format. Supported: Photos, Videos, PDF, and Documents.'));
};

export const uploadChatMedia = multer({
  storage: chatMediaStorage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit for chat media
  fileFilter: chatMediaFilter,
});

export const buildChatAttachment = (file) => {
  if (!file) return null;
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();
  let kind = 'document';
  if (mime.startsWith('image/') || /^\.(jpe?g|png|webp|svg|gif|jfif|bmp|avif|heic)$/i.test(ext)) {
    kind = 'image';
  } else if (mime.startsWith('video/') || /^\.(mp4|webm|mov|avi|mkv|m4v)$/i.test(ext)) {
    kind = 'video';
  } else if (mime === 'application/pdf' || ext === '.pdf') {
    kind = 'pdf';
  }
  return {
    url: `/uploads/chat/${file.filename}`,
    name: file.originalname,
    mime: file.mimetype,
    size: file.size,
    kind,
  };
};

