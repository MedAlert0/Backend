const express = require('express');
const db = require('../config/db');

const jwt = require('jsonwebtoken');

function createToken(userId) {
  return jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '7d' });
}

const router = express.Router();

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { username, email, password, fcm_token } = req.body;

  try {
    const [result] = await db.execute(
      'INSERT INTO user (username, email, password_hash, fcm_token) VALUES (?, ?, ?, ?)',
      [username, email, password, fcm_token || null]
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
  const { username, password } = req.body;

  try {
    const [rows] = await db.execute(
      'SELECT id FROM user WHERE username = ? AND password_hash = ?',
      [username, password]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }
    res.json({ message: 'Login successful', token: createToken(rows[0].id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login/email
router.post('/login/email', async (req, res) => {
  const { email, password } = req.body;

  try {
    const [rows] = await db.execute(
      'SELECT id FROM user WHERE email = ? AND password_hash = ?',
      [email, password]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    res.json({ message: 'Login successful', token: createToken(rows[0].id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
