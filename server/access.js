import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = value => createHash('sha256').update(value).digest('hex');
const token = bytes => randomBytes(bytes).toString('base64url');
const minute = 60 * 1000;
const day = 24 * 60 * minute;

export function createAccess({ adminToken, reviewCode, temporaryAccess, database = ':memory:', dailyLimit = 100 }) {
  if (!adminToken || adminToken.length < 32) throw Error('Задайте случайный STUDY_ADMIN_TOKEN длиной от 32 символов.');
  if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1) throw Error('STUDY_DAILY_LIMIT должен быть положительным целым числом.');

  if (reviewCode && !/^[\w-]{24}$/.test(reviewCode)) throw Error('STUDY_REVIEW_CODE должен содержать 24 символа base64url.');

  const adminHash = Buffer.from(digest(adminToken), 'hex');
  const reviewHash = reviewCode ? Buffer.from(digest(reviewCode), 'hex') : null;
  const temporary = temporaryAccess?.match(/^([a-f0-9]{64}):(\d{13})$/);
  if (temporaryAccess && !temporary) throw Error('STUDY_TEMP_ACCESS: ожидается хеш SHA-256 и время истечения через двоеточие.');
  const temporaryHash = temporary ? Buffer.from(temporary[1], 'hex') : null;
  const temporaryExpiry = temporary ? Number(temporary[2]) : 0;
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE IF NOT EXISTS pairing (
      id TEXT PRIMARY KEY, code_hash TEXT UNIQUE, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage (
      day INTEGER PRIMARY KEY, requests INTEGER NOT NULL
    );
  `);

  const createPairing = db.prepare('INSERT INTO pairing VALUES (?, ?, ?)');
  const consumePairing = db.prepare('DELETE FROM pairing WHERE code_hash = ? AND expires > ? RETURNING id');
  const createSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const lookup = db.prepare('SELECT id FROM sessions WHERE token_hash = ? AND expires > ?');
  const deletePairing = db.prepare('DELETE FROM pairing WHERE id = ?');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
  const prunePairings = db.prepare('DELETE FROM pairing WHERE expires <= ?');
  const pruneSessions = db.prepare('DELETE FROM sessions WHERE expires <= ?');
  const pruneUsage = db.prepare('DELETE FROM usage WHERE day < ?');
  const countRequest = db.prepare(`
    INSERT INTO usage VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET requests = requests + 1 WHERE requests < ?
  `);

  return {
    isAdmin(secret) {
      return timingSafeEqual(adminHash, Buffer.from(digest(secret), 'hex'));
    },
    issue() {
      const now = Date.now();
      prunePairings.run(now);
      pruneSessions.run(now);
      const id = token(12);
      const code = token(18);
      const expiresAt = now + 10 * minute;
      createPairing.run(id, digest(code), expiresAt);
      return { id, code, expiresAt };
    },
    pair(code) {
      const now = Date.now();
      const sessionToken = token(32);
      const codeHash = digest(code);
      if (reviewHash && timingSafeEqual(reviewHash, Buffer.from(codeHash, 'hex'))) {
        pruneSessions.run(now);
        const expiresAt = now + 30 * minute;
        createSession.run(token(12), digest(sessionToken), expiresAt);
        return { token: sessionToken, expiresAt };
      }

      const expiresAt = now + 30 * day;
      db.exec('BEGIN IMMEDIATE');
      try {
        const pairing = consumePairing.get(codeHash, now);
        if (pairing) createSession.run(pairing.id, digest(sessionToken), expiresAt);
        db.exec('COMMIT');
        return pairing ? { token: sessionToken, expiresAt } : null;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    session(secret) {
      return lookup.get(digest(secret), Date.now());
    },
    allowsTemporaryRequest(secret) {
      return temporaryHash !== null && Date.now() < temporaryExpiry &&
        timingSafeEqual(temporaryHash, Buffer.from(digest(secret), 'hex'));
    },
    revoke(id) {
      deletePairing.run(id);
      deleteSession.run(id);
    },
    reserveRequest() {
      const utcDay = Math.floor(Date.now() / day);
      pruneUsage.run(utcDay);
      return countRequest.run(utcDay, dailyLimit).changes === 1;
    }
  };
}
