// Ordix connector for Looker Studio (Apps Script). Reads Ordix with a person's API key (Ordix: account menu,
// API and MCP). See README.md. White-label agencies: set ORDIX to their own app address (and in appsscript.json).
var ORDIX = 'https://app.ordixit.com';
var cc = DataStudioApp.createCommunityConnector();

function isAdminUser() { return false; }

// ---- the key ----
function getAuthType() {
  return cc.newAuthTypeResponse().setAuthType(cc.AuthType.KEY).setHelpUrl(ORDIX).build();
}
function keyOk_(key) {
  if (!key || !/^ordix_[A-Za-z0-9_-]{43}$/.test(key)) return false;
  var r = UrlFetchApp.fetch(ORDIX + '/v1/clients', { headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true });
  return r.getResponseCode() === 200;
}
function setCredentials(request) {
  var key = request.key;
  if (!keyOk_(key)) return { errorCode: 'INVALID_CREDENTIALS' };
  PropertiesService.getUserProperties().setProperty('ordix.key', key);
  return { errorCode: 'NONE' };
}
function isAuthValid() { return keyOk_(PropertiesService.getUserProperties().getProperty('ordix.key')); }
function resetAuth() { PropertiesService.getUserProperties().deleteProperty('ordix.key'); }

function get_(path) {
  var key = PropertiesService.getUserProperties().getProperty('ordix.key');
  var r = UrlFetchApp.fetch(ORDIX + path, { headers: { Authorization: 'Bearer ' + key }, muteHttpExceptions: true });
  var body = JSON.parse(r.getContentText() || '{}');
  if (r.getResponseCode() !== 200) {
    cc.newUserError().setText('Ordix: ' + (body.error || ('error ' + r.getResponseCode()))).setDebugText(path).throwException();
  }
  return body;
}
var datasets_ = null;
function datasets() { if (!datasets_) datasets_ = get_('/v1/looker/datasets').datasets; return datasets_; }

// ---- the data source: a client and a dataset ----
function getConfig() {
  var config = cc.getConfig();
  config.newInfo().setId('info').setText('Choose a client and what to read. Each data source reads one dataset for one client.');
  var client = config.newSelectSingle().setId('client').setName('Client');
  get_('/v1/clients').forEach(function (c) { client.addOption(config.newOptionBuilder().setLabel(c.name + (c.domain ? ' (' + c.domain + ')' : '')).setValue(c.id)); });
  var ds = config.newSelectSingle().setId('dataset').setName('Dataset');
  datasets().forEach(function (d) { ds.addOption(config.newOptionBuilder().setLabel(d.label).setValue(d.id)); });
  return config.build();
}
function fieldsFor_(datasetId) {
  var d = datasets().filter(function (x) { return x.id === datasetId; })[0];
  if (!d) cc.newUserError().setText('Choose a dataset').throwException();
  var fields = cc.getFields(), T = cc.FieldType;
  d.fields.forEach(function (f) {
    var type = f.semanticType === 'YEAR_MONTH_DAY' ? T.YEAR_MONTH_DAY : f.semanticType === 'URL' ? T.URL : f.dataType === 'NUMBER' ? T.NUMBER : f.dataType === 'BOOLEAN' ? T.BOOLEAN : T.TEXT;
    (f.concept === 'METRIC' ? fields.newMetric() : fields.newDimension()).setId(f.name).setName(f.label).setType(type);
  });
  return fields;
}
function getSchema(request) { return { schema: fieldsFor_(request.configParams.dataset).build() }; }
function getData(request) {
  var p = request.configParams, wanted = request.fields.map(function (f) { return f.name; });
  var fields = fieldsFor_(p.dataset).forIds(wanted);
  var d = get_('/v1/looker/data/' + encodeURIComponent(p.dataset) + '/' + encodeURIComponent(p.client));
  var at = wanted.map(function (n) { return d.fields.indexOf(n); });
  return { schema: fields.build(), rows: d.rows.map(function (row) { return { values: at.map(function (i) { return i < 0 ? null : row[i]; }) }; }) };
}
