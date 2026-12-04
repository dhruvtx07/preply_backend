const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const BCRYPT_ROUNDS = 10;
const TOKEN_BYTES = 32;

const hashPassword = (plainPassword) => bcrypt.hash(plainPassword, BCRYPT_ROUNDS);

const comparePassword = (plainPassword, passwordHash) => bcrypt.compare(plainPassword, passwordHash);

const randomToken = () => crypto.randomBytes(TOKEN_BYTES).toString('hex');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const deriveAesKey = (secret) => crypto.createHash('sha256').update(String(secret || 'preply-byok-fallback')).digest();

const encryptSecret = (plain, secret) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveAesKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
};

const decryptSecret = (payload, secret) => {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 3) return null;
  try {
    const [ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveAesKey(secret), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
};

module.exports = { hashPassword, comparePassword, randomToken, sha256, encryptSecret, decryptSecret };
