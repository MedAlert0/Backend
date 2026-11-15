const db = require('../config/db');
const { HttpError } = require('../middleware/errorHandler');
const { hashPassword, verifyPassword } = require('../utils/password');
const { requireString } = require('../utils/validation');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /api/auth/register
async function register(req, res) {
  const username = requireString(req.body, 'username');
  const email = requireString(req.body, 'email').toLowerCase();
  const password = requireString(req.body, 'password');
  const fcmToken = typeof req.body.fcm_token === 'string' ? req.body.fcm_token : null;

  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Email address is not valid.');
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters long.');

  const [existing] = await db.execute(
    'SELECT username, email FROM `user` WHERE email = ? OR username = ?',
    [email, username]
  );
  if (existing.some((u) => u.email === email)) throw new HttpError(409, 'Email is already taken.');
  if (existing.length) throw new HttpError(409, 'Username is already taken.');

  const passwordHash = await hashPassword(password);
  let result;
  try {
    [result] = await db.execute(
      'INSERT INTO `user` (username, email, password_hash, fcm_token) VALUES (?, ?, ?, ?)',
      [username, email, passwordHash, fcmToken]
    );
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'Email or username is already taken.');
    throw err;
  }

  res.status(201).json({
    message: 'User registered successfully',
    userId: result.insertId,
    username,
    email
  });
}

async function login(res, column, identifier, password, fcmToken) {
  const [rows] = await db.execute(
    `SELECT id, username, email, password_hash FROM \`user\` WHERE ${column} = ?`,
    [identifier]
  );
  const user = rows[0];
  if (!user || !(await verifyPassword(password, user.password_hash))) {
    throw new HttpError(401, 'Invalid credentials.');
  }

  // Keep the device token fresh so push notifications reach the latest app install.
  if (typeof fcmToken === 'string' && fcmToken) {
    await db.execute('UPDATE `user` SET fcm_token = ? WHERE id = ?', [fcmToken, user.id]);
  }

  res.json({ message: 'Login successful', userId: user.id, username: user.username, email: user.email });
}

// POST /api/auth/login/username
async function loginWithUsername(req, res) {
  const username = requireString(req.body, 'username');
  const password = requireString(req.body, 'password');
  await login(res, 'username', username, password, req.body.fcm_token);
}

// POST /api/auth/login/email
async function loginWithEmail(req, res) {
  const email = requireString(req.body, 'email').toLowerCase();
  const password = requireString(req.body, 'password');
  await login(res, 'email', email, password, req.body.fcm_token);
}

module.exports = { register, loginWithUsername, loginWithEmail };
