const https = require('https');

const sendSms = ({ to, message }) => new Promise((resolve, reject) => {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER)
    return resolve({ skipped: true, reason: 'Twilio SMS credentials are not configured' });
  if (!to) return resolve({ skipped: true, reason: 'Recipient has no phone number' });
  const phone = String(to).replace(/[\s()-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(phone))
    return resolve({ skipped: true, reason: `Phone number is not E.164 format: ${phone}` });
  const body = new URLSearchParams({ To: phone, From: TWILIO_FROM_NUMBER, Body: String(message).slice(0, 1500) }).toString();
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');
  const request = https.request({
    hostname: 'api.twilio.com',
    path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }
  }, response => {
    let data = ''; response.setEncoding('utf8');
    response.on('data', chunk => { data += chunk; });
    response.on('end', () => {
      if (response.statusCode >= 200 && response.statusCode < 300) resolve({ sent: true, sid: JSON.parse(data).sid });
      else reject(new Error(`Twilio SMS failed (${response.statusCode}): ${data}`));
    });
  });
  request.on('error', reject);
  request.setTimeout(15000, () => request.destroy(new Error('Twilio SMS request timed out')));
  request.write(body); request.end();
});
module.exports = { sendSms };
