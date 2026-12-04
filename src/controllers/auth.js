const express = require('express');
const db = require('../config/db');

const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const SALT_ROUNDS = 10;

function createToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

const router = express.Router();

const isValidToken = (t) => typeof t === 'string' && t.length > 0 && t.length <= 4096;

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

    if (!username || !email || !password) {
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
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login/username
router.post('/login/username', async (req, res) => {
  const { username, password, fcm_token } = req.body;

  if (fcm_token != null && !isValidToken(fcm_token)) {
    return res.status(400).json({ error: 'fcm_token must be a non-empty string.' });
  }

  try {
    const [rows] = await db.execute(
      'SELECT id, password_hash FROM user WHERE username = ?',
      [username]
    );

    if (rows.length === 0 || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }
    const userId = rows[0].id;
    if (fcm_token) await saveFcmToken(userId, fcm_token);
    res.json({ message: 'Login successful', token: createToken(userId), userId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login/email
router.post('/login/email', async (req, res) => {
  const { email, password, fcm_token } = req.body;

  if (fcm_token != null && !isValidToken(fcm_token)) {
    return res.status(400).json({ error: 'fcm_token must be a non-empty string.' });
  }

  try {
    const [rows] = await db.execute(
      'SELECT id, password_hash FROM user WHERE email = ?',
      [email]
    );

    if (rows.length === 0 || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const userId = rows[0].id;
    if (fcm_token) await saveFcmToken(userId, fcm_token);
    res.json({ message: 'Login successful', token: createToken(rows[0].id), userId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/auth/fcm-token
// Registers (or with fcm_token: null, removes) the phone's push notification token.
// TODO(security): take the user id from the auth token instead of the body.
router.put('/fcm-token', async (req, res) => {
  const { userId, fcm_token } = req.body;

  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'userId must be a positive integer.' });
  }
  if (fcm_token !== null && !isValidToken(fcm_token)) {
    return res.status(400).json({ error: 'fcm_token must be a non-empty string or null.' });
  }

  try {
    if (!(await saveFcmToken(userId, fcm_token))) {
      return res.status(404).json({ error: `User with ID ${userId} does not exist.` });
    }
    res.json({ message: fcm_token ? 'FCM token saved' : 'FCM token removed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
