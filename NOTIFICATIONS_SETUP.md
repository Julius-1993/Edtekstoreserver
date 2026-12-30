# Order notification setup

- Saving a draft does not create a performance entry or send an order notification.
- Submitting an order (`pending`) emails and texts every active storekeeper.
- Approving an order emails and texts every active technical team member.
- Single and bulk approvals both notify the technical team.
- Existing requester status emails are retained.

## SMS via Twilio

Add these backend environment variables (never commit real credentials):

```env
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your_twilio_auth_token
TWILIO_FROM_NUMBER=+1xxxxxxxxxx
```

Add each storekeeper/technical staff phone number to their user profile in international E.164 format, e.g. `+2348012345678`. The backend deliberately skips invalid or missing numbers rather than guessing country codes.

Email uses existing SMTP variables: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`. If Twilio is not configured, email still sends and the backend logs that SMS was skipped. Twilio charges and destination-country permissions apply.
