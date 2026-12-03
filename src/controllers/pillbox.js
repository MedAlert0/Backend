// State of the pill box, for the app's home screen (online, fault warning).
const express = require('express');
const pillboxService = require('../services/pillboxService');

const router = express.Router();

// GET /api/pillbox
router.get('/pillbox', async (req, res) => {
  try {
    res.json(await pillboxService.getState());
  } catch (err) {
    console.error('GET /pillbox problem:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
