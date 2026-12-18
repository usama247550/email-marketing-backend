const mongoose = require('mongoose');

const campaignSchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true
  },
  projectId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Project',
    required: true
  },
  templateId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Template',
    required: true
  },
  batchIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Batch'
  }],
  totalRecipients: {
    type: Number,
    default: 0
  },
  sentCount: {
    type: Number,
    default: 0
  },
  failedCount: {
    type: Number,
    default: 0,
  },
  lastSendError: {
    type: String,
    default: null,
  },
  openedCount: {
    type: Number,
    default: 0
  },
  unsubscribedCount: {
    type: Number,
    default: 0
  },
  status: {
    type: String,
    enum: ['draft', 'sending', 'completed', 'failed'],
    default: 'draft'
  },
  sentAt: {
    type: Date
  },
  emailGapSeconds: {
    type: Number,
    default: 30,
  },
  partCount: {
    type: Number,
    default: 1,
  },
  partGapMinutes: {
    type: Number,
    default: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

campaignSchema.index({ sentAt: -1, createdAt: -1 });
campaignSchema.index({ projectId: 1, sentAt: -1, createdAt: -1 });

module.exports = mongoose.model('Campaign', campaignSchema);