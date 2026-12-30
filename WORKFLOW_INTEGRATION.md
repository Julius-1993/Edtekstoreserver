# EDTEK full-stack update

## What changed

### Backend
- Added a separate missing-item dispatch and receiver confirmation workflow.
- Added persistent dispatch/confirmation fields to the Request model.
- Added `POST /api/requests/:id/missing-items/dispatch` for admin/storekeeper. It requires dispatch notes, records the dispatch milestone, creates a one-time hashed token, and emails the receiver.
- Added public `GET` and `POST /api/deliveries/confirm-missing-items/:token` endpoints.
- Receiver confirmation is recorded separately from the original delivery confirmation.
- `PUT /api/requests/:id/complete` now rejects completion if a request has a missing-item report and either the dispatch or receiver email confirmation is absent.
- Expanded admin request-history page size to 1,000 for dashboard analytics (non-admin remains capped at 100).
- Added dashboard stock movement totals and 12-month / 30-day movement series from `Stock.history`, plus missing-issue totals.

### Frontend
- Added a dedicated public `/confirm-missing-items/:token` receiver page.
- Added a dispatch panel to the request detail screen for admin/storekeeper.
- Added separate status indicators for dispatch and receiver confirmation.
- Kept the completion action disabled until both backend milestones are present.
- Updated dashboard stock in/out chart to use the backend movement ledger and show monthly or daily trends.
- Added salesperson unit volume to the performance table.

## Required workflow

1. Customer confirms the original delivery and reports missing items.
2. Admin/storekeeper physically dispatches the outstanding items.
3. Staff records the dispatch reference/notes in the request detail page and sends the separate confirmation email.
4. Receiver opens the unique email link and confirms actual receipt.
5. Backend records `missingItemsEmailConfirmedAt`.
6. Admin can then complete the order.

The original delivery token cannot confirm the later missing-item shipment. The supplemental confirmation token is hashed in MongoDB, expires after seven days, and is invalidated after use.

## API contract

`POST /api/requests/:id/missing-items/dispatch` (admin/storekeeper):
```json
{
  "dispatchNotes": "Waybill WB-... / courier reference",
  "email": "optional override; defaults to request contact email or requester email"
}
```

Public:
- `GET /api/deliveries/confirm-missing-items/:token`
- `POST /api/deliveries/confirm-missing-items/:token` with `{ "confirmedBy": "Receiver full name" }`

The completion endpoint returns HTTP 400 with a specific error code/message when either milestone is missing.

## Configuration and deployment

- Keep your existing backend environment variables (`MONGODB_URI`, `FRONTEND_URL`, SMTP settings, etc.).
- `FRONTEND_URL` must point to the deployed frontend origin so the new confirmation link opens the correct app.
- Deploy the backend and frontend together. The frontend must be built from this matching updated source.
- Do not upload `.env`, credentials, SMTP passwords, or database secrets to source control.

## Validation performed

- Node syntax checks passed for all edited backend JavaScript.
- TypeScript's JSX transpiler parsed all frontend `.js` and `.jsx` source files without syntax diagnostics.
- A full Vite production build could not be completed in this environment because dependency installation (`npm ci`) timed out. Run `npm ci` and `npm run build` locally before deployment.
- No live MongoDB/SMTP integration test was possible here. Test the supplemental email link with a real test request before production rollout.
