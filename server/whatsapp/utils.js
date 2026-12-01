// Phone normalization preserving expressjs-baileys rules while supporting
// bare 10-digit numbers when defaultCountryCode is India (91) or explicit calling codes.
export function normalizePhone(phone, countryCode = '91') {
  if (typeof phone !== 'string' && typeof phone !== 'number') {
    return null;
  }
  let normalized = String(phone).replace(/\D/g, '');
  if (!normalized) return null;

  if (normalized.startsWith('0')) {
    normalized = countryCode + normalized.slice(1);
  } else if (countryCode === '91' && normalized.length === 10) {
    normalized = `91${normalized}`;
  }

  return /^\d{8,15}$/.test(normalized) ? normalized : null;
}

export function extractPhoneNumberFromJid(jid) {
  if (!jid || typeof jid !== 'string') return null;
  const userPart = jid.split('@')[0] || '';
  const phoneDigits = userPart.split(':')[0]?.replace(/\D/g, '') || '';
  return phoneDigits || null;
}

const MEDIA_KINDS = {
  png: { kind: 'image', mimetype: 'image/png' },
  jpg: { kind: 'image', mimetype: 'image/jpeg' },
  jpeg: { kind: 'image', mimetype: 'image/jpeg' },
  mp4: { kind: 'video', mimetype: 'video/mp4' },
  mp3: { kind: 'audio', mimetype: 'audio/mpeg' },
  ogg: { kind: 'audio', mimetype: 'audio/ogg; codecs=opus' },
  m4a: { kind: 'audio', mimetype: 'audio/mp4' },
  pdf: { kind: 'document', mimetype: 'application/pdf' },
  csv: { kind: 'document', mimetype: 'text/csv' },
  txt: { kind: 'document', mimetype: 'text/plain' },
  zip: { kind: 'document', mimetype: 'application/zip' },
  doc: { kind: 'document', mimetype: 'application/msword' },
  docx: { kind: 'document', mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  xls: { kind: 'document', mimetype: 'application/vnd.ms-excel' },
  xlsx: { kind: 'document', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  ppt: { kind: 'document', mimetype: 'application/vnd.ms-powerpoint' },
  pptx: { kind: 'document', mimetype: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
};

export function parseMediaAttachment(mediaUrl, filename) {
  if (typeof mediaUrl !== 'string') {
    return null;
  }
  let pathname;
  try {
    const url = new URL(mediaUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    pathname = url.pathname;
  } catch {
    return null;
  }

  const basename = decodeURIComponent(pathname.split('/').pop() || '');
  const ext = basename.includes('.') ? basename.split('.').pop().toLowerCase() : '';
  const media = MEDIA_KINDS[ext] ?? { kind: 'document', mimetype: 'application/octet-stream' };

  const name = typeof filename === 'string' && filename.trim() ? filename.trim() : basename || 'file';
  return { kind: media.kind, url: mediaUrl, filename: name, mimetype: media.mimetype };
}

