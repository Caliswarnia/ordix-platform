// The product name people see in the app, emails, error messages and the API. Set BRAND_NAME to change it
// (it was "Ordix" until 2026-12-08). Code names, the ordix_ API key prefix, headers and domains don't change with it.
export const BRAND = (process.env.BRAND_NAME ?? '').trim() || 'One Health';
