# Automatic lottery-report input — deployment and validation

## Changes
- Both report types start automatically after photo selection. Ticket-history photos can be selected as a batch; Add ticket page(s) reprocesses the combined saved pages, rather than adding duplicate OCR totals.
- A finished parse is read directly from the parser response, and its saved scan ID is updated on the selected business date. Pending scans appear directly in the existing Lottery Totals and Manual Sold cells; no separate review screen/button is needed.
- Employee mode exposes the relevant report inputs only while a scan is pending today. Past-date, ending-count, inventory and cash permissions remain unchanged. Both report-type drafts can coexist.
- Real zero and unreadable amounts are distinct. Unreadable or uncertain totals, and inconsistent game amounts, are highlighted. Nonzero saved amounts and confirmed existing zeros are not silently replaced. Manual sales are matched by exact unique game number, never by a guessed name or arbitrary box.
- The selected date is preserved, even during an asynchronous scan. A different/unverified receipt date never populates its fields. Uploaded photos and raw OCR results remain available in Scan history & photos.
- Historical entry edits are staged until Save is confirmed. The next focus is the first enabled empty/invalid/mismatched field in the same column/group, wrapping only when necessary.
- The existing reconciliation formulas, inventory and cash drawer calculations are unchanged.

## Deployment
1. Back up the existing site and both deployed Edge Functions.
2. Deploy the two updated Edge Functions from `supabase/functions/parse-sales-summary/index.ts` and `supabase/functions/parse-manual-instant/index.ts`, retaining the existing project settings and authentication configuration. No database migration or secret changes are required. The old function contract remains supported; updated clients pass `preserveSelectedDate`.
3. Deploy/merge the static frontend changes (`app.js`, `index.html`, `styles.css`) together. Cache-busted URLs are already included.

## Test
Run `node --check app.js` and `node --test tests/scan-workflow.test.cjs`.
The isolated regression tests simulate receipt results, date protections, correction targeting and both report types. They do not call the paid OCR endpoint or real business database.

Before deploying to employee phones, test with a non-production copy of the app and receipt images:
1. Scan a daily summary with a clearly printed zero and an unreadable amount. Confirm zero stays zero; the unreadable amount is blank/highlighted; focus lands on it. Correct it and Submit lottery totals.
2. Scan multiple instant-ticket history pages, including overlapping lines. Confirm matched games fill the Manual Sold column, negative values remain negative, and mismatching cells are highlighted. Add an extra page; verify combined parsing and no duplicate sums. Submit Manual Sold.
3. Scan a receipt from a different date: confirm no date jump and no changes to saved values.
4. Open a previous saved date as admin; edit a previously saved manual sold value; press Enter; confirm Save. Check the next empty/mismatch is selected, valid cells are skipped, and Undo preserves the old value.
5. Verify employee mode cannot edit master inventory or previous-day fields, and both scan-specific Submit buttons are visible when both reports are pending.
6. Refresh and test on employee iPhone/Android, including camera photos, cloud-sync delay and parser errors.

Do not enter test values into a live closeout.
