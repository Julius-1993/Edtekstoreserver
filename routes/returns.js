const express = require('express');
const Return = require('../models/Return');
const Stock = require('../models/Stock');
const User = require('../models/User');
const { protect, authorize } = require('../middleware/auth');
const { sendWorkflowEmail } = require('../utils/email');
const router = express.Router();
const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const access = authorize('admin', 'storekeeper', 'sales');
const technicalAccess = authorize('admin', 'technical');
const populated = q => q.populate('receivedBy acceptedBy', 'name email role').populate('reports.performedBy auditTrail.performedBy', 'name email');

router.get('/stats', protect, authorize('admin', 'storekeeper', 'sales', 'technical'), async (req, res) => {
  try {
    const [totalRepair, sentOut, underRepair] = await Promise.all([
      Return.countDocuments({ returnType: 'repair', isDeleted: { $ne: true } }),
      Return.countDocuments({ returnType: 'repair', status: 'sent_out', isDeleted: { $ne: true } }),
      Return.countDocuments({ returnType: 'repair', status: { $in: ['waiting', 'accepted', 'under_repair', 'fully_repaired'] }, isDeleted: { $ne: true } })
    ]);
    res.json({ success: true, stats: { totalRepair, sentOut, underRepair } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/', protect, authorize('admin', 'storekeeper', 'sales', 'technical'), async (req, res) => {
  try {
    const { status, returnType, q, page = 1, limit = 20 } = req.query;
    const filter = { isDeleted: { $ne: true } };
    // Technical staff must only see repair returns. Other roles retain the
    // existing ability to filter between loan and repair returns.
    if (req.user.role === 'technical') {
      filter.returnType = 'repair';
    } else if (returnType) {
      filter.returnType = returnType;
    }
    if (status) filter.status = status;
    if (q) filter.$or = [{ itemName: { $regex: escapeRegex(q), $options: 'i' } }, { serialNumber: { $regex: escapeRegex(q), $options: 'i' } }, { organization: { $regex: escapeRegex(q), $options: 'i' } }];
    const total = await Return.countDocuments(filter);
    const rows = await populated(Return.find(filter).sort({ createdAt: -1 }).skip((Math.max(1, +page) - 1) * Math.min(100, +limit)).limit(Math.min(100, +limit)));
    res.json({ success: true, returns: rows, total, pages: Math.ceil(total / Math.min(100, +limit)) });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.get('/:id', protect, authorize('admin', 'storekeeper', 'sales', 'technical'), async (req, res) => {
  try { const row = await populated(Return.findOne({ _id: req.params.id, isDeleted: { $ne: true } })); if (!row) return res.status(404).json({ success: false, message: 'Return not found' }); res.json({ success: true, return: row }); }
  catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/', protect, access, async (req, res) => {
  try {
    const { itemName, serialNumber, organization, dateReturned, returnType, repairReason, conditionNote, category } = req.body;
    if (!itemName || !serialNumber || !organization || !['loan', 'repair'].includes(returnType)) return res.status(400).json({ success: false, message: 'Item, serial number, organization and return type are required' });
    let stock = null;
    if (returnType === 'loan') {
      stock = await Stock.findOne({ serialNumber: serialNumber.trim().toUpperCase() });
      if (!stock) return res.status(400).json({ success: false, message: 'No matching inventory record found for this loan return. Add or reconcile the inventory record first.' });
      const before = stock.quantityRemaining;
      stock.quantityRemaining += 1; stock.updatedBy = req.user._id;
      stock.history.push({ action: 'returned', quantityBefore: before, quantityChange: 1, quantityAfter: stock.quantityRemaining, notes: `Loan return from ${organization}`, performedBy: req.user._id, reference: serialNumber });
      stock.status = stock.quantityRemaining === 0 ? 'out-of-stock' : (stock.quantityRemaining <= stock.minStockLevel ? 'low-stock' : 'in-stock');
      await stock.save();
    }
    const row = await Return.create({ itemName, serialNumber, organization, dateReturned: dateReturned || new Date(), returnType, repairReason: returnType === 'repair' ? (repairReason || 'other') : '', conditionNote, category: category || 'board', stock: stock?._id || null, receivedBy: req.user._id, status: returnType === 'loan' ? 'accepted' : 'waiting', auditTrail: [{ action: 'return_created', toStatus: returnType === 'loan' ? 'accepted' : 'waiting', notes: returnType === 'loan' ? 'Loan item returned to available inventory' : 'Repair return received; excluded from available stock', performedBy: req.user._id }] });
    if (returnType === 'repair') {
      const techs = await User.find({ role: 'technical', isActive: true }).select('email');
      const link = `${process.env.FRONTEND_URL}/returns/${row._id}`;
      await Promise.allSettled(techs.map(u => sendWorkflowEmail({ recipientEmail: u.email, subject: `Repair acceptance required — ${row.serialNumber}`, title: 'New repair return awaiting acceptance', details: [`Item: ${itemName} (${serialNumber})`, `School / Company: ${organization}`, `Reason: ${repairReason || 'Other'}`, `Return ID: ${row._id}`], link })));
    }
    res.status(201).json({ success: true, return: row });
  } catch (e) { res.status(400).json({ success: false, message: e.message }); }
});
router.put('/:id', protect, access, async (req, res) => {
  try {
    const row = await Return.findOne({ _id: req.params.id, isDeleted: { $ne: true } }); if (!row) return res.status(404).json({ success: false, message: 'Return not found' });
    if (row.status === 'sent_out') return res.status(400).json({ success: false, message: 'Sent-out returns are locked to preserve the audit trail' });
    const allowed = ['itemName', 'organization', 'dateReturned', 'repairReason', 'conditionNote'];
    const changes = [];
    allowed.forEach(k => { if (req.body[k] !== undefined && String(row[k] ?? '') !== String(req.body[k] ?? '')) { changes.push(`${k}: ${row[k] ?? '—'} → ${req.body[k] ?? '—'}`); row[k] = req.body[k]; } });
    if (!changes.length) return res.json({ success: true, return: row, message: 'No changes detected' });
    row.auditTrail.push({ action: 'details_updated', fromStatus: row.status, toStatus: row.status, notes: changes.join('; '), performedBy: req.user._id });
    await row.save(); res.json({ success: true, return: row });
  } catch (e) { res.status(400).json({ success: false, message: e.message }); }
});
router.delete('/:id', protect, authorize('admin'), async (req, res) => {
  try { const row = await Return.findById(req.params.id); if (!row || row.isDeleted) return res.status(404).json({ success: false, message: 'Return not found' });
    if (row.returnType === 'loan' && row.stock) {
      const stock = await Stock.findById(row.stock);
      if (stock) {
        if (stock.quantityRemaining < 1) return res.status(409).json({ success: false, message: 'Cannot reverse this loan return because available stock is already zero. Reconcile stock manually.' });
        const before = stock.quantityRemaining; stock.quantityRemaining -= 1; stock.updatedBy = req.user._id;
        stock.status = stock.quantityRemaining === 0 ? 'out-of-stock' : (stock.quantityRemaining <= stock.minStockLevel ? 'low-stock' : 'in-stock');
        stock.history.push({ action: 'adjusted', quantityBefore: before, quantityChange: -1, quantityAfter: stock.quantityRemaining, notes: `Reversed archived loan return ${row._id}`, performedBy: req.user._id, reference: String(row._id) });
        await stock.save();
      }
    }
    row.isDeleted = true; row.deletedAt = new Date(); row.auditTrail.push({ action: 'record_archived', fromStatus: row.status, toStatus: row.status, notes: row.returnType === 'loan' ? 'Record archived and available-stock increment reversed; audit history retained' : 'Record archived; audit history retained', performedBy: req.user._id }); await row.save(); res.json({ success: true }); }
  catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.put('/:id/accept', protect, technicalAccess, async (req, res) => {
  try { const row = await Return.findOne({ _id: req.params.id, isDeleted: { $ne: true } }); if (!row || row.returnType !== 'repair') return res.status(404).json({ success: false, message: 'Repair return not found' }); if (row.status !== 'waiting') return res.status(400).json({ success: false, message: 'Only waiting repairs can be accepted' }); row.status = 'accepted'; row.acceptedBy = req.user._id; row.auditTrail.push({ action: 'repair_accepted', fromStatus: 'waiting', toStatus: 'accepted', performedBy: req.user._id }); row.reports.push({ status: 'accepted', technicianName: req.user.name, performedBy: req.user._id }); await row.save(); res.json({ success: true, return: row }); }
  catch (e) { res.status(400).json({ success: false, message: e.message }); }
});
router.put('/:id/decline', protect, technicalAccess, async (req, res) => {
  try { const row = await Return.findOne({ _id: req.params.id, isDeleted: { $ne: true } }); if (!row || row.status !== 'waiting') return res.status(400).json({ success: false, message: 'Only waiting repairs can be declined' }); row.auditTrail.push({ action: 'repair_declined', fromStatus: 'waiting', toStatus: 'waiting', notes: req.body.notes || 'Declined by Technical', performedBy: req.user._id }); await row.save(); res.json({ success: true, return: row, message: 'Decline recorded; repair remains waiting for reassignment.' }); }
  catch (e) { res.status(400).json({ success: false, message: e.message }); }
});
router.post('/:id/reports', protect, technicalAccess, async (req, res) => {
  try {
    const row = await Return.findOne({ _id: req.params.id, isDeleted: { $ne: true } }); if (!row || row.returnType !== 'repair') return res.status(404).json({ success: false, message: 'Repair return not found' });
    const { diagnosis, status, dateRepaired, dateSentBack, technicianName, notes } = req.body;
    if (row.status === 'sent_out') return res.status(400).json({ success: false, message: 'This repair has already been sent out and is closed.' });
    const allowed = ['accepted', 'in_progress', 'fully_repaired', 'sent_out'];
    if (!allowed.includes(status)) return res.status(400).json({ success: false, message: 'Invalid technical repair status' });
    if (status === 'sent_out' && row.status !== 'fully_repaired') return res.status(400).json({ success: false, message: 'Mark fully repaired before marking sent out' });
    const previous = row.status;
    row.reports.push({ diagnosis, status, dateRepaired: dateRepaired || (status === 'fully_repaired' ? new Date() : undefined), dateSentBack: dateSentBack || (status === 'sent_out' ? new Date() : undefined), technicianName: technicianName || req.user.name, notes, performedBy: req.user._id });
    row.status = status === 'in_progress' ? 'under_repair' : status;
    if (status === 'sent_out') row.sentOutAt = dateSentBack || new Date();
    row.auditTrail.push({ action: 'technical_report_added', fromStatus: previous, toStatus: row.status, notes: diagnosis || notes, performedBy: req.user._id });
    await row.save(); res.json({ success: true, return: row });
  } catch (e) { res.status(400).json({ success: false, message: e.message }); }
});
module.exports = router;
