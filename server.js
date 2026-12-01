require('dotenv').config();
const express = require('express');
const cors = require('cors');
const db = require('./src/config/db');
const mqttService = require('./src/services/mqttService');
const requireAuth = require('./src/middleware/auth');
const notificationService = require('./src/services/notificationService');

const app = express();
app.use(cors());
app.use(express.json());

app.use('/api/auth', require('./src/controllers/auth'));
app.use('/api', requireAuth, require('./src/controllers/medicine'));
app.use('/api', requireAuth, require('./src/controllers/schedule'));
app.use('/api', requireAuth, require('./src/controllers/compartment').createCompartmentRouter(mqttService));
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

app.get('/test', async (req, res) => {
  try {
    await mqttService.sendTestMessage();
    res.status(200).send();
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`MedAlert server running on port ${PORT}`);
  require('./src/services/schedulerService').start();
});