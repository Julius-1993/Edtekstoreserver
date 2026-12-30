const { sendWorkflowEmail } = require('./email');
const { sendSms } = require('./sms');

const notifyUsers = async ({ users, subject, title, details, link, smsMessage }) => {
  const tasks = [];
  for (const user of users || []) {
    if (user.email) tasks.push(sendWorkflowEmail({ recipientEmail: user.email, subject, title, details, link }));
    if (user.phone) tasks.push(sendSms({ to: user.phone, message: smsMessage }));
  }
  const results = await Promise.allSettled(tasks);
  results.forEach(result => {
    if (result.status === 'rejected') console.error('Workflow notification failed:', result.reason?.message || result.reason);
    else if (result.value?.skipped) console.warn('SMS notification skipped:', result.value.reason);
  });
  return results;
};
module.exports = { notifyUsers };
