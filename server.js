require('dotenv').config();

// Without a secret every token could be forged (or none could be checked): refuse to start.
if (!process.env.JWT_SECRET) {
  console.error('JWT_SECRET is not set (add it to .env). Refusing to start.');
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.warn('JWT_SECRET is short: use a long random value, e.g. `openssl rand -hex 32`.');
}
const express = require('express');
const cors = require('cors');
const db = require('./src/config/db');
const mqttService = require('./src/services/mqttService');
const requireAuth = require('./src/middleware/auth');
const notificationService = require('./src/services/notificationService');

const app = express();
app.use(cors());
app.use(express.json());

// Public: register and log in. (PUT /api/auth/fcm-token checks the token itself.)
app.use('/api/auth', require('./src/controllers/auth'));

// Everything else under /api needs a valid login token.
app.use('/api', requireAuth);
app.use('/api', require('./src/controllers/medicine'));
app.use('/api', require('./src/controllers/schedule'));
app.use('/api', require('./src/controllers/compartment').createCompartmentRouter(mqttService));
app.use('/api', require('./src/controllers/pillbox'));
app.use('/api', require('./src/controllers/notifications'));

app.get('/health', async (req, res) => {
  try {
    const [rows] = await db.query('SELECT 1 AS connected');
    res.json({
      status: 'ok',
      database: rows[0].connected === 1 ? 'connected' : 'error',
      mqtt: mqttService.client.connected ? 'connected' : 'disconnected',
      notifications: notificationService.isEnabled() ? 'enabled' : 'disabled'
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`MedAlert server running on port ${PORT}`);
  require('./src/services/schedulerService').start();
});