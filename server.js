require('dotenv').config();
const express = require('express');
const cors = require('cors');
const db = require('./src/config/db');
const mqttService = require('./src/services/mqttService');

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', async (req, res) => {
  try {
    const [rows] = await db.query('SELECT 1 AS connected');
    res.json({
      status: 'ok',
      database: rows[0].connected === 1 ? 'connected' : 'error',
      mqtt: mqttService.client.connected ? 'connected' : 'disconnected'
    });
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
});

app.listen(3000, () => {
  console.log('MedAlert server running on port 3000');
});