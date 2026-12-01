import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const messagesSendPath = path.join(
  __dirname,
  'node_modules',
  'baileys',
  'lib',
  'Socket',
  'messages-send.js'
);

if (!fs.existsSync(messagesSendPath)) {
  console.warn('[BAILEYS FIX] baileys/lib/Socket/messages-send.js not found; skipping.');
  process.exit(0);
}

let src = fs.readFileSync(messagesSendPath, 'utf8');
let changed = false;

// Fix 1: Handle both @lid and @hosted.lid when detecting own companion device on retry resend (lines ~671)
const oldIsParticipantLid = 'const isParticipantLid = isLidUser(participant.jid);';
const newIsParticipantLid =
  'const isParticipantLid = isLidUser(participant.jid) || isHostedLidUser(participant.jid);';
if (src.includes(oldIsParticipantLid)) {
  src = src.replace(oldIsParticipantLid, newIsParticipantLid);
  changed = true;
}

// Fix 2 (Error 479 smax-invalid root cause):
// Line ~672 checks `isParticipantLid ? meLid : meId` and wraps DSM for own companion device,
// but line ~756 checked ONLY `areJidsSameUser(participant.jid, meId)`, dropping `stanza.attrs.recipient = destinationJid`
// for own companion `@lid` devices (e.g., `22128225194116:6@lid`) and causing WhatsApp server Error 479.
const oldRecipientCheck = 'else if (areJidsSameUser(participant.jid, meId)) {';
const newRecipientCheck =
  'else if (areJidsSameUser(participant.jid, (isLidUser(participant.jid) || isHostedLidUser(participant.jid)) ? meLid : meId)) {';
if (src.includes(oldRecipientCheck)) {
  src = src.replace(oldRecipientCheck, newRecipientCheck);
  changed = true;
} else if (!src.includes(newRecipientCheck)) {
  throw new Error('[BAILEYS FIX] Expected stanza recipient addressing block not found in messages-send.js');
}

if (changed) {
  fs.writeFileSync(messagesSendPath, src, 'utf8');
  console.log('[BAILEYS FIX] ✅ Applied Error 479 @lid companion retry addressing fix in baileys/lib/Socket/messages-send.js');
} else {
  console.log('[BAILEYS FIX] ✅ Baileys @lid companion retry addressing fix already present (idempotent).');
}

