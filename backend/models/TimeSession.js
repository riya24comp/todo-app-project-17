const mongoose = require('mongoose');

/**
 * Mirrors database/models/TimeSession.js for the backend Mongoose singleton.
 * SYNCHRONIZATION REQUIREMENT: Any future schema or index changes approved for
 * database/models/TimeSession.js must be kept in sync with this file.
 */
const timeSessionSchema = new mongoose.Schema({
  task_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  start_time: {
    type: Date,
    required: true
  },
  end_time: {
    type: Date,
    default: null
  },
  duration_minutes: {
    type: Number,
    default: 0
  },
  status: {
    type: String,
    enum: ['running', 'paused', 'completed'],
    default: 'running'
  }
}, { timestamps: true, autoIndex: false });

module.exports = mongoose.models.TimeSession || mongoose.model('TimeSession', timeSessionSchema);
