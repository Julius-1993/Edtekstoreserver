const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema({
  diagnosis: { type: String, trim: true },
  status: { type: String, enum: ['waiting', 'accepted', 'in_progress', 'fully_repaired', 'sent_out'], required: true },
  dateRepaired: Date,
  dateSentBack: Date,
  technicianName: String,
  notes: String,
  performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  createdAt: { type: Date, default: Date.now }
});
const auditSchema = new mongoose.Schema({
  action: String, fromStatus: String, toStatus: String, notes: String,
  performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  timestamp: { type: Date, default: Date.now }
});
const returnSchema = new mongoose.Schema({
  itemName: { type: String, required: true, trim: true },
  serialNumber: { type: String, required: true, trim: true, uppercase: true },
  category: { type: String, enum: ['board', 'ops', 'other'], default: 'board' },
  stock: { type: mongoose.Schema.Types.ObjectId, ref: 'Stock', default: null },
  organization: { type: String, required: true, trim: true },
  dateReturned: { type: Date, required: true, default: Date.now },
  returnType: { type: String, enum: ['loan', 'repair'], required: true },
  repairReason: { type: String, enum: ['screen_issues', 'power_issues', 'backlight_issue', 'damage', 'other', ''], default: '' },
  conditionNote: String,
  status: { type: String, enum: ['waiting', 'accepted', 'under_repair', 'fully_repaired', 'sent_out'], default: 'waiting' },
  receivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  acceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  sentOutAt: Date,
  isDeleted: { type: Boolean, default: false },
  deletedAt: Date,
  reports: [reportSchema],
  auditTrail: [auditSchema]
}, { timestamps: true });
returnSchema.index({ serialNumber: 1, status: 1 });
returnSchema.index({ organization: 1, dateReturned: -1 });
module.exports = mongoose.model('Return', returnSchema);
