const express = require('express');
const mongoose = require('mongoose');
const {
  startTimer,
  pauseTimer,
  stopTimer,
  editTimeEntry,
  deleteTimeEntry,
  getActiveTimer,
  getSessionHistory,
  getTaskSummary,
  getTimeSummary
} = require('../controllers/timerController');
const { protect } = require('../middleware/authMiddleware');

const router = express.Router();

// Fail fast with HTTP 503 before protect queries MongoDB for user lookup
const requireDbConnection = (req, res, next) => {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).json({
      message: 'Database connection is unavailable'
    });
  }
  return next();
};

router.use(requireDbConnection);
router.use(protect);

router.post('/start', startTimer);
router.post('/pause', pauseTimer);
router.post('/stop', stopTimer);
router.patch('/edit', editTimeEntry);
router.delete('/delete', deleteTimeEntry);
router.get('/active', getActiveTimer);

// Reporting endpoints (static /summary before parameterized /summary/:taskId)
router.get('/sessions', getSessionHistory);
router.get('/summary', getTimeSummary);
router.get('/summary/:taskId', getTaskSummary);

module.exports = router;
