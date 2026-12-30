const express = require('express');
const crypto = require('crypto');
const Request = require('../models/Request');
const Stock = require('../models/Stock');
const { protect, authorize } = require('../middleware/auth');
const { sendDeliveryConfirmationEmail, sendStatusEmail, sendWorkflowEmail } = require('../utils/email');
const User = require('../models/User');
const { notifyUsers } = require('../utils/notifications');

const router = express.Router();
const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

//NON-PARAM ROUTES FIRST 

// GET all requests
router.get('/', protect, async (req, res) => {
  try {
    const { status, page = 1, limit = 20, from, to, organization, q, sortBy = 'createdAt', sortOrder = 'desc' } = req.query;
    const query = {};
    if (status) query.status = status;
    if (organization) query.toOrganization = { $regex: escapeRegex(organization), $options: 'i' };
    if (from || to) query.createdAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    if (q) { const matchedUsers = await User.find({ name: { $regex: escapeRegex(q), $options: 'i' } }).distinct('_id'); query.$or = [{ requestNumber: { $regex: escapeRegex(q), $options: 'i' } }, { toOrganization: { $regex: escapeRegex(q), $options: 'i' } }, { requestedBy: { $in: matchedUsers } }]; }
    if (req.user.role === 'sales') query.requestedBy = req.user._id;
    if (req.user.role === 'technical') {
      query.status = { $in: ['approved','processing','shipped','confirmed','completed'] };
    }
    const total = await Request.countDocuments(query);
    const requests = await Request.find(query)
      .populate('requestedBy', 'name email department role')
      .populate({ path: 'workflowLog.performedBy', select: 'name email role' })
      .populate('approvedBy technicalBy shippedBy', 'name email')
      .sort({ [(['createdAt','updatedAt','requestNumber','toOrganization','status'].includes(sortBy) ? sortBy : 'createdAt')]: sortOrder === 'asc' ? 1 : -1 })
      .limit(Math.min(100, Math.max(1, parseInt(limit))))
      .skip((parseInt(page) - 1) * parseInt(limit));
    res.json({ success: true, requests, total, pages: Math.ceil(total / limit) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// POST create request (sales, admin) — supports draft
router.post('/', protect, authorize('sales', 'admin'), async (req, res) => {
  try {
    const { items, toOrganization, toDepartment, priority, requestNotes,
      contactPerson, contactPhone, contactEmail, deliveryAddress, expectedDeliveryDate, isDraft } = req.body;

    const populatedItems = [];
    for (const item of items) {
      const stock = await Stock.findById(item.stockId);
      if (!stock) return res.status(404).json({ success: false, message: `Stock not found: ${item.stockId}` });
      if (!isDraft && stock.quantityRemaining < item.quantity) {
        return res.status(400).json({ success: false, message: `Insufficient stock for "${stock.name}". Available: ${stock.quantityRemaining}` });
      }
      populatedItems.push({
        stock: stock._id, serialNumber: stock.serialNumber,
        name: stock.name, specification: stock.specification,
        category: stock.category, screenSize: stock.screenSize,
        unit: stock.unit, quantityRequested: item.quantity, quantityApproved: 0
      });
    }

    const status = isDraft ? 'draft' : 'pending';
    const request = await Request.create({
      items: populatedItems, toOrganization, toDepartment,
      priority: priority || 'SSS,JSS&PRY Only', requestNotes, contactPerson,
      contactPhone, contactEmail, deliveryAddress, expectedDeliveryDate,
      requestedBy: req.user._id, status,
      workflowLog: [{ stage: isDraft ? 'Draft Saved' : 'Request Submitted', status, performedBy: req.user._id, notes: requestNotes }]
    });

    await request.populate('requestedBy', 'name email department role');
    if (!isDraft) {
      const storekeepers = await User.find({ role: 'storekeeper', isActive: true }).select('name email phone');
      const admins = await User.find({ role: 'admin', isActive: true }).select('name email');
      const link = `${process.env.FRONTEND_URL}/requests/${request._id}`;
      const details = [`Order ID: ${request.requestNumber}`, `School / Company: ${request.toOrganization}`, `Items: ${request.items.map(i => `${i.name} (${i.serialNumber}) × ${i.quantityRequested}`).join(', ')}`, `Requested by: ${req.user.name}`];
      await Promise.all([
        notifyUsers({ users: storekeepers, subject: `New order ${request.requestNumber} requires review`, title: 'A new order has been submitted', details, link, smsMessage: `EDTEK: New order ${request.requestNumber} from ${req.user.name} for ${request.toOrganization} is awaiting storekeeper review.` }),
        notifyUsers({ users: admins, subject: `New order ${request.requestNumber} submitted`, title: 'A new order has been submitted', details, link, smsMessage: `EDTEK: New order ${request.requestNumber} submitted by ${req.user.name}.` })
      ]);
    }
    res.status(201).json({ success: true, request });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

// Bulk approve — MUST be before /:id
router.put('/bulk/approve', protect, authorize('storekeeper', 'admin'), async (req, res) => {
  try {
    const { requestIds, action, rejectionReason } = req.body;
    const results = [];
    for (const id of requestIds) {
      try {
        const request = await Request.findById(id).populate('requestedBy', 'name email').populate('items.stock');
        if (!request || request.status !== 'pending') continue;
        if (action === 'approve') {
          for (const item of request.items) {
            item.quantityApproved = item.quantityRequested;
            const stock = await Stock.findById(item.stock._id || item.stock);
            if (stock) {
              const qBefore = stock.quantityRemaining;
              stock.quantityRemaining -= item.quantityApproved;
              stock.quantityDispatched += item.quantityApproved;
              stock.updatedBy = req.user._id;
              stock.history.push({ action:'dispatched', quantityBefore:qBefore, quantityChange:-item.quantityApproved, quantityAfter:stock.quantityRemaining, notes:`Bulk approved #${request.requestNumber}`, performedBy:req.user._id, reference:request.requestNumber });
              await stock.save();
            }
          }
          request.status = 'approved'; request.approvedBy = req.user._id; request.approvedAt = new Date();
          request.workflowLog.push({ stage:'Approved (Bulk)', status:'approved', performedBy:req.user._id });
          try { await sendStatusEmail({ recipientEmail:request.requestedBy.email, subject:`Request #${request.requestNumber} — Approved`, message:`Your request <strong>#${request.requestNumber}</strong> to <strong>${request.toOrganization}</strong> has been <span style="color:#16a34a;font-weight:700;">approved</span> and forwarded to the Technical Team.`, requestNumber:request.requestNumber }); } catch(e){}
          const techs = await User.find({ role: 'technical', isActive: true }).select('name email phone');
          const link = `${process.env.FRONTEND_URL}/requests/${request._id}`;
          const details = [`Order ID: ${request.requestNumber}`, `School / Company: ${request.toOrganization}`, `Items: ${request.items.map(i => `${i.name} (${i.serialNumber}) × ${i.quantityApproved}`).join(', ')}`];
          await notifyUsers({ users: techs, subject: `Approved order ${request.requestNumber} — technical processing`, title: 'A newly approved order is waiting for the Technical Team', details, link, smsMessage: `EDTEK: Order ${request.requestNumber} for ${request.toOrganization} has been approved and is awaiting technical processing.` });
        } else {
          request.status = 'rejected'; request.rejectionReason = rejectionReason; request.approvedBy = req.user._id;
          request.workflowLog.push({ stage:'Rejected (Bulk)', status:'rejected', performedBy:req.user._id, notes:rejectionReason });
          try { await sendStatusEmail({ recipientEmail:request.requestedBy.email, subject:`Request #${request.requestNumber} — Rejected`, message:`Your request <strong>#${request.requestNumber}</strong> has been <span style="color:#dc2626;font-weight:700;">rejected</span>.<br><strong>Reason:</strong> ${rejectionReason||'No reason provided'}`, requestNumber:request.requestNumber }); } catch(e){}
        }
        await request.save();
        results.push({ id, requestNumber:request.requestNumber, status:request.status });
      } catch(e){ console.error('Bulk error:', e.message); }
    }
    res.json({ success:true, message:`Processed ${results.length} requests`, results });
  } catch (err) { res.status(500).json({ success:false, message:err.message }); }
});

// PARAM ROUTES

// GET single
router.get('/:id', protect, async (req, res) => {
  try {
    const request = await Request.findById(req.params.id)
      .populate('requestedBy', 'name email department role')
      .populate('approvedBy technicalBy shippedBy softwareUpdatedBy', 'name email')
      .populate('items.stock', 'name serialNumber quantityRemaining');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    res.json({ success: true, request });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// PUT edit draft (sales owner only, only while draft)
router.put('/:id/draft', protect, authorize('sales', 'admin'), async (req, res) => {
  try {
    const { items, toOrganization, toDepartment, priority, requestNotes,
      contactPerson, contactPhone, contactEmail, deliveryAddress, expectedDeliveryDate } = req.body;
    const request = await Request.findById(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (!['draft'].includes(request.status)) return res.status(400).json({ success: false, message: 'Only draft requests can be edited' });
    if (request.requestedBy.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Not authorized to edit this request' });
    }

    if (items) {
      const populatedItems = [];
      for (const item of items) {
        const stock = await Stock.findById(item.stockId);
        if (!stock) return res.status(404).json({ success: false, message: `Stock not found: ${item.stockId}` });
        populatedItems.push({ stock: stock._id, serialNumber: stock.serialNumber, name: stock.name, specification: stock.specification, category: stock.category, screenSize: stock.screenSize, unit: stock.unit, quantityRequested: item.quantity, quantityApproved: 0 });
      }
      request.items = populatedItems;
    }

    if (toOrganization) request.toOrganization = toOrganization;
    if (toDepartment)   request.toDepartment   = toDepartment;
    if (priority)       request.priority        = priority;
    if (requestNotes !== undefined) request.requestNotes = requestNotes;
    if (contactPerson !== undefined) request.contactPerson = contactPerson;
    if (contactPhone  !== undefined) request.contactPhone  = contactPhone;
    if (contactEmail  !== undefined) request.contactEmail  = contactEmail;
    if (deliveryAddress !== undefined) request.deliveryAddress = deliveryAddress;
    if (expectedDeliveryDate !== undefined) request.expectedDeliveryDate = expectedDeliveryDate;

    await request.save();
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// PUT submit draft → pending
router.put('/:id/submit', protect, authorize('sales', 'admin'), async (req, res) => {
  try {
    const request = await Request.findById(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'draft') return res.status(400).json({ success: false, message: 'Only draft requests can be submitted' });
    if (request.requestedBy.toString() !== req.user._id.toString() && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Not authorized' });
    }
    // validate stock quantities now
    for (const item of request.items) {
      const stock = await Stock.findById(item.stock);
      if (stock && stock.quantityRemaining < item.quantityRequested) {
        return res.status(400).json({ success: false, message: `Insufficient stock for "${item.name}". Available: ${stock.quantityRemaining}` });
      }
    }
    request.status = 'pending';
    request.workflowLog.push({ stage: 'Request Submitted', status: 'pending', performedBy: req.user._id });
    await request.save();
    // A draft only notifies staff when it is actually submitted.
    await request.populate('requestedBy', 'name email role');
    const storekeepers = await User.find({ role: 'storekeeper', isActive: true }).select('name email phone');
    const admins = await User.find({ role: 'admin', isActive: true }).select('name email');
    const link = `${process.env.FRONTEND_URL}/requests/${request._id}`;
    const details = [`Order ID: ${request.requestNumber}`, `School / Company: ${request.toOrganization}`, `Items: ${request.items.map(i => `${i.name} (${i.serialNumber}) × ${i.quantityRequested}`).join(', ')}`, `Requested by: ${request.requestedBy?.name || req.user.name}`];
    await Promise.all([
      notifyUsers({ users: storekeepers, subject: `New order ${request.requestNumber} requires review`, title: 'A draft order has now been submitted', details, link, smsMessage: `EDTEK: Order ${request.requestNumber} from ${request.requestedBy?.name || req.user.name} for ${request.toOrganization} has been submitted and is awaiting storekeeper review.` }),
      notifyUsers({ users: admins, subject: `New order ${request.requestNumber} submitted`, title: 'A draft order has now been submitted', details, link, smsMessage: `EDTEK: Order ${request.requestNumber} has been submitted.` })
    ]);
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// PUT approve/reject (storekeeper, admin)
router.put('/:id/approve', protect, authorize('storekeeper', 'admin'), async (req, res) => {
  try {
    const { action, approvalNotes, rejectionReason, approvedItems } = req.body;
    const request = await Request.findById(req.params.id).populate('requestedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'pending') return res.status(400).json({ success: false, message: 'Request already processed' });

    if (action === 'reject') {
      request.status = 'rejected'; request.rejectionReason = rejectionReason;
      request.approvalNotes = approvalNotes; request.approvedBy = req.user._id;
      request.workflowLog.push({ stage:'Rejected', status:'rejected', performedBy:req.user._id, notes:rejectionReason });
      try { await sendStatusEmail({ recipientEmail:request.requestedBy.email, subject:`Request #${request.requestNumber} — Rejected`, message:`Your request <strong>#${request.requestNumber}</strong> to <strong>${request.toOrganization}</strong> has been <span style="color:#dc2626;font-weight:700;">rejected</span>.<br><br><strong>Reason:</strong> ${rejectionReason||'No reason provided'}`, requestNumber:request.requestNumber }); } catch(e){ console.error('Email:', e.message); }
    } else if (action === 'approve') {
      for (const item of request.items) {
        const approved = approvedItems?.[item._id.toString()] ?? item.quantityRequested;
        item.quantityApproved = Math.min(approved, item.quantityRequested);
        if (item.quantityApproved > 0) {
          const stock = await Stock.findById(item.stock);
          if (stock) {
            const qBefore = stock.quantityRemaining;
            stock.quantityRemaining -= item.quantityApproved;
            stock.quantityDispatched += item.quantityApproved;
            stock.updatedBy = req.user._id;
            stock.history.push({ action:'dispatched', quantityBefore:qBefore, quantityChange:-item.quantityApproved, quantityAfter:stock.quantityRemaining, notes:`Approved for Request #${request.requestNumber}`, performedBy:req.user._id, reference:request.requestNumber });
            await stock.save();
          }
        }
      }
      request.status = 'approved'; request.approvalNotes = approvalNotes;
      request.approvedBy = req.user._id; request.approvedAt = new Date();
      request.workflowLog.push({ stage:'Approved', status:'approved', performedBy:req.user._id, notes:approvalNotes });
      try { await sendStatusEmail({ recipientEmail:request.requestedBy.email, subject:`Request #${request.requestNumber} — Approved ✅`, message:`Your request <strong>#${request.requestNumber}</strong> to <strong>${request.toOrganization}</strong> has been <span style="color:#16a34a;font-weight:700;">approved</span>.<br><br>It has been forwarded to the Technical Team for processing.`, requestNumber:request.requestNumber }); } catch(e){ console.error('Email:', e.message); }
      const techs = await User.find({ role: 'technical', isActive: true }).select('name email phone');
      const link = `${process.env.FRONTEND_URL}/requests/${request._id}`;
      const details = [`Order ID: ${request.requestNumber}`, `School / Company: ${request.toOrganization}`, `Items: ${request.items.map(i => `${i.name} (${i.serialNumber}) × ${i.quantityApproved}`).join(', ')}`];
      await notifyUsers({ users: techs, subject: `Approved order ${request.requestNumber} — technical processing`, title: 'A newly approved order is waiting for the Technical Team', details, link, smsMessage: `EDTEK: Order ${request.requestNumber} for ${request.toOrganization} has been approved and is awaiting technical processing.` });
    }
    await request.save();
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// PUT start processing (technical, admin)
router.put('/:id/process', protect, authorize('technical', 'admin'), async (req, res) => {
  try {
    const { technicalNotes } = req.body;
    const request = await Request.findById(req.params.id).populate('requestedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'approved') return res.status(400).json({ success: false, message: 'Request must be approved first' });
    request.status = 'processing'; request.technicalNotes = technicalNotes;
    request.technicalBy = req.user._id; request.processingStartedAt = new Date();
    request.workflowLog.push({ stage:'Processing', status:'processing', performedBy:req.user._id, notes:technicalNotes });
    await request.save();
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// PUT update software checklist (technical, admin)
router.put('/:id/software', protect, authorize('technical', 'admin'), async (req, res) => {
  try {
    const { softwareChecklist } = req.body;
    const request = await Request.findById(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (!['processing','shipped','confirmed','completed'].includes(request.status)) {
      return res.status(400).json({ success: false, message: 'Software checklist can only be updated after processing starts' });
    }
    request.softwareChecklist = softwareChecklist;
    request.softwareUpdatedAt = new Date();
    request.softwareUpdatedBy = req.user._id;
    request.workflowLog.push({ stage:'Software Checklist Updated', status:request.status, performedBy:req.user._id, notes:`${softwareChecklist.length} software items updated` });
    await request.save();
    await request.populate('softwareUpdatedBy', 'name email');
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// PUT mark as shipped (technical, admin)
router.put('/:id/ship', protect, authorize('technical', 'admin'), async (req, res) => {
  try {
    const { shippingNotes } = req.body;
    const request = await Request.findById(req.params.id).populate('requestedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'processing') return res.status(400).json({ success: false, message: 'Request must be in processing first' });
    request.status = 'shipped'; request.shippingNotes = shippingNotes;
    request.shippedBy = req.user._id; request.shippedAt = new Date();
    request.workflowLog.push({ stage:'Shipped', status:'shipped', performedBy:req.user._id, notes:shippingNotes });
    const token = crypto.randomBytes(32).toString('hex');
    request.deliveryToken = token;
    request.deliveryTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const recipientEmail = request.contactEmail || request.requestedBy.email;
    try {
      await sendDeliveryConfirmationEmail({ request, recipientEmail, confirmationToken: token });
      request.emailSentAt = new Date();
      // also notify requester if different
      if (request.contactEmail && request.contactEmail !== request.requestedBy.email) {
        await sendStatusEmail({ recipientEmail:request.requestedBy.email, subject:`Request #${request.requestNumber} — Shipped `, message:`Your request <strong>#${request.requestNumber}</strong> to <strong>${request.toOrganization}</strong> has been <span style="color:#2563eb;font-weight:700;">shipped</span>.<br><br>A delivery confirmation email has been sent to the recipient.`, requestNumber:request.requestNumber });
      }
    } catch(e){ console.error('Delivery email error:', e.message); }
    await request.save();
    res.json({ success: true, request });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// Record dispatch of items reported missing and send a separate receiver confirmation link.
router.post('/:id/missing-items/dispatch', protect, authorize('admin', 'storekeeper'), async (req, res) => {
  try {
    const { dispatchNotes, email } = req.body;
    if (!dispatchNotes || !String(dispatchNotes).trim()) {
      return res.status(400).json({ success: false, message: 'Dispatch details are required' });
    }
    const request = await Request.findById(req.params.id).populate('requestedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (!request.missingItemsNote || !String(request.missingItemsNote).trim()) {
      return res.status(400).json({ success: false, message: 'This request has no missing items recorded' });
    }
    if (request.status === 'completed') {
      return res.status(400).json({ success: false, message: 'Completed requests cannot be changed' });
    }
    if (request.missingItemsConfirmedAt) {
      return res.status(400).json({ success: false, message: 'Outstanding items have already been confirmed as received' });
    }
    const recipientEmail = String(email || request.contactEmail || request.requestedBy?.email || '').trim();
    if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
      return res.status(400).json({ success: false, message: 'A valid receiver email address is required' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    request.missingItemsDispatchNotes = String(dispatchNotes).trim();
    request.missingItemsDispatchedAt = new Date();
    request.missingItemsDispatchedBy = req.user._id;
    request.missingItemsConfirmationToken = token;
    request.missingItemsConfirmationTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    request.workflowLog.push({ stage: 'Outstanding Items Dispatched', status: request.status, performedBy: req.user._id, notes: String(dispatchNotes).trim() });
    await request.save();

    const confirmUrl = `${process.env.FRONTEND_URL}/confirm-missing-items/${token}`;
    const { sendWorkflowEmail } = require('../utils/email');
    try {
      await sendWorkflowEmail({
        recipientEmail,
        subject: `Outstanding Items Receipt Required — ${request.requestNumber}`,
        title: 'Please confirm receipt of outstanding items',
        details: [
          `Request: ${request.requestNumber}`,
          `Organization: ${request.toOrganization}`,
          `Previously reported missing items: ${request.missingItemsNote}`,
          `Dispatch details: ${request.missingItemsDispatchNotes}`,
          'Only confirm after physically receiving all outstanding items.'
        ],
        link: confirmUrl
      });
    } catch (mailError) {
      console.error('Missing-items confirmation email failed:', mailError.message);
      return res.status(502).json({ success: false, message: 'Dispatch was recorded, but the confirmation email could not be sent. Please retry dispatch to issue a new link.' });
    }
    await request.populate('missingItemsDispatchedBy', 'name email');
    res.json({ success: true, message: 'Dispatch recorded and receiver confirmation email sent', request });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// PUT mark as completed
router.put('/:id/complete', protect, authorize('admin', 'storekeeper'), async (req, res) => {
  try {
    const request = await Request.findById(req.params.id);
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (request.status !== 'confirmed') return res.status(400).json({ success: false, message: 'Request must be confirmed before completing' });
    if (request.missingItemsNote && String(request.missingItemsNote).trim() && !request.missingItemsConfirmedAt) {
      return res.status(400).json({ success: false, message: 'Outstanding items must be dispatched and separately confirmed by the receiver before this request can be completed' });
    }
    request.status = 'completed'; request.completedAt = new Date();
    request.workflowLog.push({ stage:'Completed', status:'completed', performedBy:req.user._id, notes:'Marked as completed' });
    await request.save();
    res.json({ success: true, request });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// POST resend email
router.post('/:id/resend-email', protect, authorize('storekeeper', 'technical', 'admin'), async (req, res) => {
  try {
    const request = await Request.findById(req.params.id).populate('requestedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    const token = crypto.randomBytes(32).toString('hex');
    request.deliveryToken = token;
    request.deliveryTokenExpiry = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const recipientEmail = req.body.email || request.contactEmail || request.requestedBy.email;
    await sendDeliveryConfirmationEmail({ request, recipientEmail, confirmationToken: token });
    request.emailSentAt = new Date();
    await request.save();
    res.json({ success: true, message: 'Email resent' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ── WAYBILL: generate shareable token
router.post('/:id/waybill', protect, authorize('storekeeper', 'technical', 'admin'), async (req, res) => {
  try {
    const request = await Request.findById(req.params.id)
      .populate('requestedBy', 'name email department role')
      .populate('approvedBy technicalBy shippedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Request not found' });
    if (!['processing','shipped','confirmed','completed'].includes(request.status)) {
      return res.status(400).json({ success: false, message: 'Waybill only available from processing stage' });
    }
    if (!request.waybillToken) {
      request.waybillToken = crypto.randomBytes(24).toString('hex');
      await request.save();
    }
    const waybillUrl = `${process.env.FRONTEND_URL}/waybill/${request.waybillToken}`;
    res.json({ success: true, waybillToken: request.waybillToken, waybillUrl, request });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

module.exports = router;
