const express = require('express');
const db = require('../config/db');
const router = express.Router();

router.post('/compartment', async (req, res) => {
  try {
    
    res.json({ message: 'Medication successfully removed', medicationId: id });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    res.status(500).json({ error: err.message });
  } finally {
    if (conn) conn.release();
  }
});

module.exports = router;