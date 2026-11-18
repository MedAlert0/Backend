require('dotenv').config();
const mqttService = require('../src/services/mqttService');

const WAIT_FOR_REPLY_MS = 20000;
const { client } = mqttService;

client.on('message', (topic, payload) => {
  if (topic === 'pills/status') {
    console.log('ESP32 replied:', payload.toString());
  }
});

client.once('connect', async () => {
  try {
    await mqttService.sendTestMessage();
    console.log(`Test message sent. Waiting ${WAIT_FOR_REPLY_MS / 1000}s for replies on pills/status...`);
  } catch (err) {
    console.error('Failed to send test message:', err.message);
    process.exit(1);
  }

  setTimeout(() => {
    client.end();
    process.exit(0);
  }, WAIT_FOR_REPLY_MS);
});
