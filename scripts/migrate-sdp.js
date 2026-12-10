// Loads ticket history from ManageEngine ServiceDesk Plus into Nexus.
//
//   From the SDP Cloud API (v3):
//     SDP_BASE_URL=https://sdpondemand.manageengine.com/app/<portal>/api/v3 SDP_TOKEN=<Zoho OAuth access token> \
//       node scripts/migrate-sdp.js [--since 2025-01-01] [--limit 500] [--no-notes] [--dry-run]
//   From a CSV export (Requests › Export as CSV):
//     node scripts/migrate-sdp.js --csv requests.csv [--dry-run]
//
// Safe to re-run: requests already imported (external_ref "SDP-<id>") are skipped.
// The OAuth token needs the SDPOnDemand.requests.READ scope.
import { readFileSync } from 'node:fs';
import { bootstrap } from '../src/bootstrap.js';
import { mapRequest, importRecords, parseCsv, csvRowToRequest, sdpClient } from '../src/migrate.js';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : null; };
const flag = (k) => args.includes(`--${k}`);
const dryRun = flag('dry-run');

bootstrap();
const csv = opt('csv');
let records = [];
if (csv) {
  records = parseCsv(readFileSync(csv, 'utf8')).map(csvRowToRequest).filter((r) => r.id).map(mapRequest);
  console.log(`Read ${records.length} request(s) from ${csv}`);
} else {
  if (!process.env.SDP_BASE_URL || !process.env.SDP_TOKEN) {
    console.error('Set SDP_BASE_URL and SDP_TOKEN, or pass --csv <file>. See the header of this script.');
    process.exit(2);
  }
  const client = sdpClient({ baseUrl: process.env.SDP_BASE_URL, token: process.env.SDP_TOKEN });
  const limit = Number(opt('limit')) || Infinity;
  for await (const r of client.requests({ since: opt('since'), limit, withNotes: !flag('no-notes') })) {
    records.push(mapRequest(r));
    if (records.length % 100 === 0) console.log(`  fetched ${records.length}…`);
  }
  console.log(`Fetched ${records.length} request(s) from ServiceDesk Plus`);
}
const result = importRecords(records, { dryRun });
console.log(`${dryRun ? '[dry-run] would import' : 'Imported'} ${result.imported}, skipped ${result.skipped} already present, failed ${result.failed}.`);
for (const e of result.errors) console.log(`  ! ${e}`);
process.exit(result.failed ? 1 : 0);
