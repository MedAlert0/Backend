const express = require('express');
const { asyncHandler } = require('../middleware/errorHandler');
const auth = require('../controllers/authController');
const medications = require('../controllers/medicationController');
const schedule = require('../controllers/scheduleController');

// Routes follow docs/api-documentation.yaml; this router is mounted at /api in server.js.
const router = express.Router();

router.post('/auth/register', asyncHandler(auth.register));
router.post('/auth/login/username', asyncHandler(auth.loginWithUsername));
router.post('/auth/login/email', asyncHandler(auth.loginWithEmail));

router
  .route('/medications')
  .get(asyncHandler(medications.listMedications))
  .post(asyncHandler(medications.createMedication))
  .put(asyncHandler(medications.updateMedication))
  .delete(asyncHandler(medications.deleteMedication));

router.get('/schedule', asyncHandler(schedule.getSchedule));

module.exports = router;
