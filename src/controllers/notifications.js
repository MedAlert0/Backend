const express = require('express');
const notificationService = require('../services/notificationService');

const router = express.Router();

// POST /api/notifications/test   (needs the login token)
// Sends a test push notification to the logged-in user's phone.
// Useful to check the FCM setup end to end.
router.post('/notifications/test', async (req, res) => {
  if (!notificationService.isEnabled()) {
    return res.status(503).json({ error: 'Push notifications are not configured on the server.' });
  }

  try {
    const result = await notificationService.sendToUser(req.userId, {
      title: 'MedAlert test',
      body: 'Push notifications are working.',
      data: { type: 'test' },
    });

    if (result.sent === 0) {
      return res.status(404).json({ error: 'No device received the notification.', ...result });
    }
    res.json({ message: 'Test notification sent', ...result });
  } catch (err) {
    // e.g. the database is down: answer instead of leaving the request hanging.
    console.error('POST /notifications/test problem:', err);
    res.status(500).json({ error: 'Something went wrong on the server. Please try again.' });
  }
});

module.exports = router;
