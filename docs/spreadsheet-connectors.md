# Spreadsheet connections

## Google Sheets

`createSheetsConnector()` implements real Google Sheets API calls with the same record interface as the CRM adapters. It is not a claim that a real Google account has been connected or tested. The application must keep credentials encrypted per company and authorise each use against the owning line.

Configuration:

```json
{
  "spreadsheetId": "the_id_from_the_Google_Sheets_URL",
  "sheetName": "Customers",
  "referenceColumn": "Customer reference",
  "writableFields": [],
  "allowNonAtomicUpdates": false
}
```

Server-only credentials are `clientId`, `clientSecret` and `refreshToken`. They must come from a separate Google Sheets OAuth grant; the existing Calendar grant does not supply Sheets access. For reading, request `https://www.googleapis.com/auth/spreadsheets.readonly`; permitted writes need `https://www.googleapis.com/auth/spreadsheets`. Enable the Sheets API for the OAuth application. Consent may cover more spreadsheets than this connector uses; Switchboard additionally restricts requests to the configured spreadsheet ID and exact worksheet name. There is no arbitrary URL fetcher.

The first row must contain unique text headers. The reference column must contain distinct text IDs: do not use a row number, a formula or an automatically formatted numeric cell. Store mobile numbers as text with their international `+` prefix. The prototype reads at most 2,000 customer rows and 30 columns, with up to 1,000 characters per value. It rejects duplicate references, missing configured fields and spreadsheet errors.

`inspect()` returns fields, a `headerVersion` hash, record count and `conditionalUpdates:false`. Persist its `headerVersion` in connection configuration after reviewing the mapping; subsequent reads reject reordered or renamed columns. Paging cursors bind to a full worksheet snapshot, so a change between pages requires a new preview. `read(id)` fetches the current worksheet and locates the stable reference; it does not use a cached row number as identity. Formula results may be read, but formula reference cells and formula overwrites are rejected.

Updates require all of the following: `allowNonAtomicUpdates:true`, an explicit writable-field allowlist, a fresh `expectedVersion` from `read()`, unchanged record data and non-formula target cells. The request uses `RAW`, so a string starting with `=` is stored as text. It changes only the selected cells and then reads the record again to verify the result. Reference IDs are immutable.

**Concurrency limit:** Google Sheets cell writes here have no atomic compare-and-set. Another user can edit or move rows between the check and write. Pre/post checks catch many changes but cannot prevent every race or undo a wrong-row write caused by a simultaneous row move. Keep updates disabled for shared sheets being edited concurrently. Use a transactional CRM/API, or a separately reviewed locked write service, before enabling autonomous updates. Ambiguous failures require review, not automatic retry.

Official references checked 25 November 2026:

- [Google Sheets read/write values and RAW input](https://developers.google.com/workspace/sheets/api/guides/values)
- [Spreadsheet get, selected ranges and field masks](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get)
- [Google OAuth offline access](https://developers.google.com/identity/protocols/oauth2/web-server)

## Excel `.xlsx` files

`parseExcelImport(buffer,{sheetName})` returns `{columns,rows}` for the existing customer import preview/confirmation flow. This is a snapshot import; it is not Microsoft 365/OneDrive live synchronisation and does not modify the original workbook. Legacy `.xls`, `.xlsm` and encrypted workbooks are unsupported.

- Select the exact worksheet name. The parser never silently chooses the first sheet.
- Maximum 2 MB uploaded ZIP, 8 MB total expanded contents, 4 MB per member and 200 members.
- ZIP metadata, local headers, sizes, checksums, entry boundaries and names are checked before the library extracts the workbook.
- Reject formulas, macros, external links, embedded/ActiveX content, DTDs/entities, unsafe paths, unlisted/overlapping members and non-UTF-8 XML.
- Use a header row and 1–500 customer rows, up to 30 distinct columns. Converted flat JSON must also fit the existing 180 KB import limit and 1,000-character field limit. Split large files into batches.
- Text references keep leading zeros. Dates become ISO strings; cells intended as references or mobiles should be explicitly formatted/stored as text.

The parser uses pinned `read-excel-file@9.3.20` ([maintainer documentation](https://gitlab.com/catamphetamine/read-excel-file)), installed from npm with scripts disabled. Its ZIP reader is preceded by the bounded archive checks above. The generated `examples/customers/spreadsheet-demo.xlsx` is a small fictional upload fixture, not a customer data source.

## Verification and remaining setup

Seven automated tests cover stable IDs/paging, pinned schema changes, duplicate/formula IDs, default-denied and version-checked writes, field protection, RAW text, provider error sanitisation/response caps, a real XLSX file, formula/macro/external-link rejection and archive limits/corruption. Provider calls are mocked. Live Google OAuth, spreadsheet permissions, concurrent real edits and a Microsoft Graph connector have not been tested or implemented here.
