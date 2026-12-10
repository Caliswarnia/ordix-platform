// The product name people see in the app, emails, error messages and the API. Set BRAND_NAME to change it
// (it was "One Health" from 2026-12-08 to 2026-12-10, at the owner's request, then Ordix again). Code names, the ordix_ API key prefix, headers and domains don't change with it.
export const BRAND = (process.env.BRAND_NAME ?? '').trim() || 'Ordix';
