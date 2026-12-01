// Manual open / close of pill box compartments (e.g. for refilling).
// The request is validated and forwarded to the box on pills/open or pills/close.
// Scheduled doses keep going through the scheduler (pills/intake).
const express = require('express');
const { validateCompartments } = require('../utils/compartments');

// `mqtt` must provide isConnected() and publishCompartments(action, compartments).
// It is passed in so the routes can be tested without a real broker.
function createCompartmentRouter(mqtt) {
  const router = express.Router();

  const handle = (action) => async (req, res) => {
    const result = validateCompartments(req.body);
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }

    if (!mqtt.isConnected()) {
      return res.status(503).json({ error: 'The pill box broker is not connected. Try again later.' });
    }

    try {
      await mqtt.publishCompartments(action, result.compartments);
    } catch (err) {
      console.error(`Failed to publish pills/${action}:`, err.message);
      return res.status(503).json({ error: `Could not send the ${action} command to the pill box.` });
    }

    res.json({ message: 'sent', action, compartments: result.compartments });
  };

  // POST /api/compartments/open   body: { "compartments": [1, 3, 5] }
  router.post('/compartments/open', handle('open'));
  // POST /api/compartments/close  body: { "compartments": [1, 3, 5] }
  router.post('/compartments/close', handle('close'));

  return router;
}

module.exports = { createCompartmentRouter };
