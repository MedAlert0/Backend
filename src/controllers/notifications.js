const express = require('express');
const notificationService = require('../services/notificationService');

const router = express.Router();

// POST /api/notifications/test
// Sends a test push notification to one user (body: { userId }) or, without a
// userId, to every registered device. Useful to check the FCM setup end to end.
router.post('/notifications/test', async (req, res) => {
  const { userId } = req.body || {};
  if (userId != null && (!Number.isInteger(userId) || userId <= 0)) {
    return res.status(400).json({ error: 'userId must be a positive integer.' });
  }
  if (!notificationService.isEnabled()) {
    return res.status(503).json({ error: 'Push notifications are not configured on the server.' });
  }

  const message = {
    title: 'MedAlert test',
    body: 'Push notifications are working.',
    data: { type: 'test' },
  };
  const result = userId != null
    ? await notificationService.sendToUser(userId, message)
    : await notificationService.sendToAll(message);

  if (result.sent === 0) {
    return res.status(404).json({ error: 'No device received the notification.', ...result });
  }
  res.json({ message: 'Test notification sent', ...result });
});

module.exports = router;
