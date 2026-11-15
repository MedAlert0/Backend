// Load .env from the app folder, not the current working directory
// (Nginx Unit on Hera may start the app from a different directory).
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const db = require('./src/config/db');
const mqttService = require('./src/services/mqttService'); // Starts MQTT client on boot
const apiRoutes = require('./src/routes');
const { notFound, errorHandler } = require('./src/middleware/errorHandler');

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', async (req, res) => {
  let database;
  try {
    const [rows] = await db.query('SELECT 1 AS connected');
    database = rows[0].connected === 1 ? 'connected' : 'error';
  } catch (err) {
    database = `error: ${err.message}`;
  }
  const mqttConnected = mqttService.client.connected;

  res.status(database === 'connected' ? 200 : 500).json({
    status: database === 'connected' && mqttConnected ? 'ok' : 'degraded',
    database,
    mqtt: mqttConnected ? 'connected' : 'disconnected',
    mqttDetails: mqttService.status
  });
});

app.use('/api', apiRoutes);

app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`MedAlert server running on port ${PORT}`);
});