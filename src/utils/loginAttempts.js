// Locks an account for 15 minutes after 5 wrong passwords, so nobody can
// guess a password by trying thousands of them.
// Kept in memory: everything resets when the server restarts.

const MAX_WRONG = 5;
const LOCK_MS = 15 * 60 * 1000; // 15 minutes in milliseconds

// One entry per account that recently had a wrong password:
//   key -> { wrong: how many wrong passwords, until: when this entry is forgotten }
const attempts = new Map();

// How many minutes the account is still locked for, or 0 if it may log in.
function minutesLocked(key) {
  const entry = attempts.get(key);
  if (!entry) return 0;

  const msLeft = entry.until - Date.now();
  if (msLeft <= 0) {
    attempts.delete(key); // the 15 minutes are over: start fresh
    return 0;
  }
  return entry.wrong >= MAX_WRONG ? Math.ceil(msLeft / 60000) : 0;
}

// Counts one login attempt as wrong. Each one restarts the 15 minutes, so the
// lock always lasts a full 15 minutes from the attempt that caused it.
function countAttempt(key) {
  const entry = attempts.get(key) ?? { wrong: 0 };
  entry.wrong += 1;
  entry.until = Date.now() + LOCK_MS;
  attempts.set(key, entry);
}

// Forgets the account's wrong attempts (called after a correct password).
function clearAttempts(key) {
  attempts.delete(key);
}

// Once a minute, throw away entries whose 15 minutes are over, so the list
// cannot keep growing. unref() lets the server shut down without waiting for this.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of attempts) {
    if (entry.until <= now) attempts.delete(key);
  }
}, 60 * 1000).unref();

module.exports = { minutesLocked, countAttempt, clearAttempts };
