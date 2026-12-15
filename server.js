require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const app = express();

app.use(cors({
  origin: [
    'http://localhost:5173',
    'https://edtek-store-frontend.vercel.app',
    /\.vercel\.app$/
  ],
  credentials: true
}))
app.use(express.json());

app.use('/api/auth', require('./routes/auth'));
app.use('/api/stock', require('./routes/stock'));
app.use('/api/requests', require('./routes/requests'));
app.use('/api/deliveries', require('./routes/delivery'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/returns', require('./routes/returns'));

// Public waybill endpoint (no auth needed for printing)
app.get('/api/waybill/:token', async (req, res) => {
  try {
    const Request = require('./models/Request');
    const request = await Request.findOne({ waybillToken: req.params.token })
      .populate('requestedBy', 'name email department')
      .populate('approvedBy technicalBy shippedBy', 'name email');
    if (!request) return res.status(404).json({ success: false, message: 'Waybill not found' });
    if (!['processing','shipped','confirmed','completed'].includes(request.status))
      return res.status(400).json({ success: false, message: 'Waybill not yet available' });
    res.json({ success: true, request });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.get('/api/health', (req, res) => res.json({ status: 'OK', timestamp: new Date() }));

// Test email route
app.get('/api/test-email', require('./middleware/auth').protect, require('./middleware/auth').authorize('admin'), async (req, res) => {
  const { sendStatusEmail } = require('./utils/email');
  try {
    await sendStatusEmail({
      recipientEmail: process.env.EMAIL_USER,
      subject: 'EDTEK StoreTrack — Test Email',
      message: 'If you see this, the email system is working correctly!',
      requestNumber: 'TEST-001'
    });
    res.json({ success: true, message: 'Email sent! Check your inbox.' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(err.status || 500).json({ success: false, message: err.message || 'Server error' });
});

const PORT = process.env.PORT || 5000;
mongoose.connect(process.env.MONGODB_URI)
  .then(() => {
    console.log('MongoDB Connected');
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch(err => {
    console.error('MongoDB connection error:', err.message);
    process.exit(1);
  });
