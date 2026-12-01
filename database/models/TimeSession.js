const mongoose = require('mongoose');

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
}, { timestamps: true });

module.exports = mongoose.model('TimeSession', timeSessionSchema);