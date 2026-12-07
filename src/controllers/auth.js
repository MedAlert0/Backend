const express = require('express');
const db = require('../config/db');

const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const requireAuth = require('../middleware/auth');
const { minutesLocked, countAttempt, clearAttempts } = require('../utils/loginAttempts');
const SALT_ROUNDS = 10;

function createToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

const router = express.Router();

const isValidToken = (t) => typeof t === 'string' && t.length > 0 && t.length <= 4096;
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

// When the user does not exist we still run bcrypt against this throwaway hash,
// so a wrong username takes as long as a wrong password. Otherwise an attacker
// could time the answers to find out which usernames / emails are registered.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', SALT_ROUNDS);

// True only when the user exists and the password matches. Always runs bcrypt once.
async function checkPassword(rows, password) {
  const hash = rows.length > 0 ? rows[0].password_hash : DUMMY_HASH;
  const matches = await bcrypt.compare(password, hash);
  return rows.length > 0 && matches;
}

// Logs the real error on the server but only tells the caller something went wrong:
// database messages can reveal table and column names to an attacker.
function serverError(res, route, err) {
  console.error(`${route} problem:`, err);
  res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
}

// Stores the phone's FCM token for a user (null clears it, e.g. on logout).
// A token belongs to one phone, so it is removed from any other account first:
// otherwise a phone that switched accounts would get every alert twice.
async function saveFcmToken(userId, fcmToken) {
  if (fcmToken) {
    await db.execute('UPDATE user SET fcm_token = NULL WHERE fcm_token = ? AND id <> ?', [fcmToken, userId]);
  }
  const [result] = await db.execute('UPDATE user SET fcm_token = ? WHERE id = ?', [fcmToken, userId]);
  return result.affectedRows > 0;
}

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { username, email, password, fcm_token } = req.body;

  if (fcm_token != null && !isValidToken(fcm_token)) {
    return res.status(400).json({ error: 'fcm_token must be a non-empty string.' });
  }

  if (!isNonEmptyString(username) || !isNonEmptyString(email) || !isNonEmptyString(password)) {
    return res.status(400).json({ error: 'Username, email and password are required.' });
  }
  if (password.length < 8 || Buffer.byteLength(password) > 72) {
    return res.status(400).json({ error: 'Password must be 8 to 72 characters.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    if (fcm_token) {
      await db.execute('UPDATE user SET fcm_token = NULL WHERE fcm_token = ?', [fcm_token]);
    }
    const [result] = await db.execute(
      'INSERT INTO user (username, email, password_hash, fcm_token) VALUES (?, ?, ?, ?)',
      [username, email, passwordHash, fcm_token || null]
    );

    res.status(201).json({
      message: 'User registered successfully',
      userId: result.insertId,
      username,
      email
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      const field = err.message.includes('username') ? 'Username' : 'Email';
      return res.status(409).json({ error: `${field} is already taken.` });
    }
    serverError(res, 'POST /auth/register', err);
  }
});

// The two ways to find a user when logging in. Fixed SQL text: the typed value
// is only ever passed through the "?", never pasted into the query.
const FIND_USER = {
  username: 'SELECT id, password_hash FROM user WHERE username = ?',
  email: 'SELECT id, password_hash FROM user WHERE email = ?',
};

// Shared by both login routes. `field` is 'username' or 'email'.
function loginRoute(field) {
  return async (req, res) => {
    const { password, fcm_token } = req.body || {};
    const value = (req.body || {})[field];

    if (fcm_token != null && !isValidToken(fcm_token)) {
      return res.status(400).json({ error: 'fcm_token must be a non-empty string.' });
    }
    if (!isNonEmptyString(value) || !isNonEmptyString(password)) {
      return res.status(400).json({ error: `${field === 'email' ? 'Email' : 'Username'} and password are required.` });
    }

    try {
      const [rows] = await db.execute(FIND_USER[field], [value]);

      // Count per real account, so logging in by username and by email share one
      // count. Names that match no account are counted by the typed name, and get
      // locked the same way, so the lock does not reveal which accounts exist.
      const key = rows.length > 0 ? `user:${rows[0].id}` : `name:${value.trim().toLowerCase()}`;

      const minutes = minutesLocked(key);
      if (minutes > 0) {
        return res.status(429).json({
          error: `Too many login attempts. Please try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        });
      }

      // Count the attempt before checking the password: requests sent at the same
      // moment then cannot all slip past the lock. A correct password clears it.
      countAttempt(key);
      if (!(await checkPassword(rows, password))) {
        return res.status(401).json({ error: 'Invalid credentials.' });
      }
      clearAttempts(key);

      const userId = rows[0].id;
      if (fcm_token) await saveFcmToken(userId, fcm_token);
      res.json({ message: 'Login successful', token: createToken(userId), userId });
    } catch (err) {
      serverError(res, `POST /auth/login/${field}`, err);
    }
  };
}

// POST /api/auth/login/username
router.post('/login/username', loginRoute('username'));

// POST /api/auth/login/email
router.post('/login/email', loginRoute('email'));

// PUT /api/auth/fcm-token   (needs the login token)
// Registers (or with fcm_token: null, removes) the phone's push notification token
// for the logged-in user. Any userId in the body is ignored: the user comes from
// the token, so nobody can attach their phone to someone else's account.
router.put('/fcm-token', requireAuth, async (req, res) => {
  const { fcm_token } = req.body || {};
  const userId = req.userId;

  if (fcm_token !== null && !isValidToken(fcm_token)) {
    return res.status(400).json({ error: 'fcm_token must be a non-empty string or null.' });
  }

  try {
    if (!(await saveFcmToken(userId, fcm_token))) {
      return res.status(404).json({ error: 'User does not exist.' });
    }
    res.json({ message: fcm_token ? 'FCM token saved' : 'FCM token removed' });
  } catch (err) {
    serverError(res, 'PUT /auth/fcm-token', err);
  }
});

module.exports = router;
