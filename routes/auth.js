const express = require('express');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const User    = require('../models/User');
const { protect, authorize } = require('../middleware/auth');
const { sendWelcomeEmail } = require('../utils/email');

const router  = express.Router();
const signToken = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRE || '7d' });

// ─── ADMIN: Create user with temp password + reset link ──────────────────────
router.post('/create-user', protect, authorize('admin'), async (req, res) => {
  try {
    const { name, email, password, role, department, phone } = req.body;
    if (!name || !email || !role)
      return res.status(400).json({ success: false, message: 'Name, email and role are required' });

    const existing = await User.findOne({ email });
    if (existing) return res.status(400).json({ success: false, message: 'Email already registered' });

    // Generate reset token for first-time password setup (valid 72hrs)
    const resetToken  = crypto.randomBytes(32).toString('hex');
    const tokenHashed = crypto.createHash('sha256').update(resetToken).digest('hex');

    const user = await User.create({
      name, email, password: password || crypto.randomBytes(24).toString('hex'), role, department, phone,
      createdBy:         req.user._id,
      isTempPassword:    true,
      tempPasswordExpiry: new Date(Date.now() + 72 * 60 * 60 * 1000), // setup window: 72h
      resetPasswordToken:  tokenHashed,
      resetPasswordExpiry: new Date(Date.now() + 72 * 60 * 60 * 1000)  // reset link valid 72h
    });

    const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;

    try {
      await sendWelcomeEmail({ name, email, role, resetUrl, expiryHours: 72 });
    } catch (e) { console.error('Welcome email error:', e.message); }

    res.status(201).json({ success: true, user });
  } catch (err) {
    console.error('Create user error:', err.message);
    res.status(400).json({ success: false, message: err.message });
  }
});

// ADMIN: Resend secure password setup link (72h)
router.post('/users/:id/resend-reset', protect, authorize('admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const resetToken  = crypto.randomBytes(32).toString('hex');
    const tokenHashed = crypto.createHash('sha256').update(resetToken).digest('hex');

    user.resetPasswordToken  = tokenHashed;
    user.resetPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    user.isTempPassword = true;
    user.tempPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    await user.save();

    const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;

    await sendWelcomeEmail({
      name: user.name,
      email: user.email,
      password: null,
      role: user.role,
      resetUrl,
      expiryHours: 72,
      isForgot: true
    });

    res.json({ success: true, message: 'Secure reset link sent (valid 72h)' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// LOGIN
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ success: false, message: 'Email and password required' });

    const user = await User.findOne({ email }).select('+password +isTempPassword +tempPasswordExpiry');
    if (!user || !(await user.comparePassword(password)))
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    if (!user.isActive) return res.status(401).json({ success: false, message: 'Account deactivated. Contact admin.' });
    if (user.isFlagged)  return res.status(401).json({ success: false, message: 'Account flagged. Contact admin.' });

    // Block login if temp password has expired (72h setup window passed without resetting)
    if (user.isTempPassword && user.tempPasswordExpiry && new Date() > user.tempPasswordExpiry) {
      return res.status(401).json({
        success: false,
        message: 'Your temporary password has expired. Please contact your admin to resend a new reset link.',
        code: 'TEMP_PASSWORD_EXPIRED'
      });
    }

    user.lastLogin = new Date();
    user.activityLog.push({ action: 'login', details: 'User logged in', timestamp: new Date() });
    if (user.activityLog.length > 100) user.activityLog = user.activityLog.slice(-100);
    await user.save();

    const token = signToken(user._id);
    const userObj = user.toJSON();

    // Tell frontend if user must reset password
    res.json({
      success: true,
      token,
      user: userObj,
      mustResetPassword: !!user.isTempPassword
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ─── GET ME ───────────────────────────────────────────────────────────────────
router.get('/me', protect, (req, res) => res.json({ success: true, user: req.user }));

// ─── GET ALL USERS (admin) ────────────────────────────────────────────────────
router.get('/users', protect, authorize('admin'), async (req, res) => {
  try {
    const users = await User.find({})
      .select('-password')
      .populate('createdBy', 'name email')
      .populate('flaggedBy', 'name email')
      .sort({ createdAt: -1 });
    res.json({ success: true, users });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── GET SINGLE USER (admin) ──────────────────────────────────────────────────
router.get('/users/:id', protect, authorize('admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
      .select('-password')
      .populate('createdBy flaggedBy', 'name email');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── UPDATE USER (admin) ──────────────────────────────────────────────────────
router.put('/users/:id', protect, authorize('admin'), async (req, res) => {
  try {
    const { name, email, role, department, phone, isActive } = req.body;
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (name     !== undefined) user.name       = name;
    if (email    !== undefined) user.email      = email;
    if (role     !== undefined) user.role       = role;
    if (department !== undefined) user.department = department;
    if (phone    !== undefined) user.phone      = phone;
    if (isActive !== undefined) user.isActive   = isActive;
    user.activityLog.push({ action: 'profile_updated', details: 'Updated by admin', timestamp: new Date() });
    await user.save();
    res.json({ success: true, user: user.toJSON() });
  } catch (err) { res.status(400).json({ success: false, message: err.message }); }
});

// ─── ADMIN RESET USER PASSWORD ────────────────────────────────────────────────
router.put('/users/:id/reset-password', protect, authorize('admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const resetToken = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.resetPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    user.isTempPassword = true;
    user.tempPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    user.activityLog.push({ action: 'password_reset_link_issued', details: 'Secure password reset link issued by admin', timestamp: new Date() });
    await user.save();
    if (!process.env.FRONTEND_URL) return res.status(500).json({ success: false, message: 'FRONTEND_URL is not configured on the server' });
    const resetUrl = `${process.env.FRONTEND_URL.replace(/\/$/, '')}/reset-password/${resetToken}`;
    await sendWelcomeEmail({ name: user.name, email: user.email, role: user.role, resetUrl, expiryHours: 72, isForgot: true });
    res.json({ success: true, message: 'Secure password reset link sent. It expires in 72 hours.' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── FLAG / UNFLAG USER (admin) ───────────────────────────────────────────────
router.put('/users/:id/flag', protect, authorize('admin'), async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(400).json({ success: false, message: 'You cannot flag or unflag your own account' });
    }

    const shouldFlag = typeof req.body.isFlagged === 'boolean' ? req.body.isFlagged : !user.isFlagged;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';

    if (shouldFlag && !user.isFlagged) {
      if (!reason) return res.status(400).json({ success: false, message: 'A reason is required to flag a user' });
      user.isActiveBeforeFlag = user.isActive !== false;
      user.isFlagged = true;
      user.isActive = false;
      user.flagReason = reason;
      user.flaggedAt = new Date();
      user.flaggedBy = req.user._id;
      user.activityLog.push({ action: 'flagged', details: reason, timestamp: new Date() });
    } else if (!shouldFlag && user.isFlagged) {
      // Restore the account's exact previous active/inactive state.
      if (typeof user.isActiveBeforeFlag === 'boolean') user.isActive = user.isActiveBeforeFlag;
      user.isFlagged = false;
      user.flagReason = undefined;
      user.flaggedAt = undefined;
      user.flaggedBy = undefined;
      user.isActiveBeforeFlag = undefined;
      user.activityLog.push({ action: 'unflagged', details: 'Flag removed by administrator', timestamp: new Date() });
    }

    await user.save();
    res.json({ success: true, user: user.toJSON(), message: user.isFlagged ? 'User flagged and access blocked' : 'User unflagged' });
  } catch (err) {
    console.error('Flag/unflag user error:', err);
    res.status(500).json({ success: false, message: 'Unable to update user flag' });
  }
});

// ─── DELETE USER (admin) ──────────────────────────────────────────────────────
router.delete('/users/:id', protect, authorize('admin'), async (req, res) => {
  try {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid user ID' });
    }
    if (req.params.id === req.user._id.toString()) {
      return res.status(400).json({ success: false, message: 'You cannot delete your own account' });
    }
    const deletedUser = await User.findOneAndDelete({ _id: req.params.id });
    if (!deletedUser) return res.status(404).json({ success: false, message: 'User not found or already deleted' });
    res.json({ success: true, message: `User ${deletedUser.email} deleted successfully`, deletedUserId: deletedUser._id });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ success: false, message: 'Unable to delete user' });
  }
});

// ─── SELF: Change own password (after temp password login) ───────────────────
router.put('/change-password', protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!newPassword || newPassword.length < 6)
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });

    const user = await User.findById(req.user._id).select('+password');
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    if (currentPassword) {
      const ok = await user.comparePassword(currentPassword);
      if (!ok) return res.status(401).json({ success: false, message: 'Current password is wrong' });
    }

    user.password          = newPassword;
    user.isTempPassword    = false;
    user.tempPasswordExpiry = undefined;
    user.activityLog.push({ action: 'password_changed', details: 'User changed own password', timestamp: new Date() });
    await user.save();
    res.json({ success: true, message: 'Password changed successfully' });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

// ─── PUBLIC: Forgot password (no login/token required) ────────────────────────
router.post('/forgot-password', async (req, res) => {
  try {
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email) return res.status(400).json({ success: false, message: 'Email address is required' });

    const user = await User.findOne({ email });
    // Avoid revealing whether an address belongs to an account.
    if (!user) return res.json({ success: true, message: 'If that email exists, a reset link has been sent.' });
    if (!process.env.FRONTEND_URL) {
      console.error('FRONTEND_URL is not configured');
      return res.status(500).json({ success: false, message: 'Password reset is temporarily unavailable. Contact the system administrator.' });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const tokenHashed = crypto.createHash('sha256').update(resetToken).digest('hex');
    user.resetPasswordToken = tokenHashed;
    user.resetPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    user.isTempPassword = true;
    user.tempPasswordExpiry = new Date(Date.now() + 72 * 60 * 60 * 1000);
    await user.save();

    const resetUrl = `${process.env.FRONTEND_URL.replace(/\/$/, '')}/reset-password/${resetToken}`;
    await sendWelcomeEmail({ name: user.name, email: user.email, password: null, role: user.role, resetUrl, expiryHours: 72, isForgot: true });
    res.json({ success: true, message: 'If that email exists, a reset link has been sent.' });
  } catch (err) {
    console.error('Forgot password error:', err.message);
    res.status(500).json({ success: false, message: 'Failed to send reset email' });
  }
});

// ─── PUBLIC: Reset password via token ─────────────────────────────────────────
router.post('/reset-password/:token', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password || password.length < 6)
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });

    const hashed = crypto.createHash('sha256').update(req.params.token).digest('hex');
    const user   = await User.findOne({ resetPasswordToken: hashed, resetPasswordExpiry: { $gt: Date.now() } });
    if (!user) return res.status(400).json({ success: false, message: 'Reset link invalid or expired' });

    user.password            = password;
    user.isTempPassword      = false;
    user.tempPasswordExpiry  = undefined;
    user.resetPasswordToken  = undefined;
    user.resetPasswordExpiry = undefined;
    user.activityLog.push({ action: 'password_reset_via_link', details: 'Password reset via email link', timestamp: new Date() });
    await user.save();

    const token = signToken(user._id);
    res.json({ success: true, message: 'Password reset! You can now log in.', token, user: user.toJSON() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});



module.exports = router;
