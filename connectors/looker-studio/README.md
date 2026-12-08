# Ordix connector for Looker Studio

A Looker Studio community connector (Apps Script) that reads Ordix data with an Ordix API key. Each data source is one
dataset for one client: Search Console by week, top queries and pages, tracked keywords, site health history, GA4
channels, weeks and AI-assistant visits, Ordix web analytics (days, pages, channels) and Google reviews.

## Set it up once (the agency)

1. Go to https://script.google.com, make a new project named "Ordix", and paste `Code.gs` and `appsscript.json`
   (Project settings: tick "Show appsscript.json"). White-label agencies: change `ORDIX` in `Code.gs` and the
   address in `appsscript.json` (`urlFetchWhitelist`, URLs) to their own app address. Point `logoUrl` at a
   square logo image you host (Looker Studio shows it in the connector list).
2. Deploy, then Test deployments, and copy the Head deployment ID (for a fixed version, use Deploy, New deployment,
   and copy its Deployment ID instead). The connector link is
   `https://lookerstudio.google.com/datasources/create?connectorId=DEPLOYMENT_ID`. Share that link with your team.

## Use it (each person)

1. In Ordix: account menu, API and MCP, make a key.
2. Open the connector link, authorize, paste the key, choose a client and a dataset, then Connect.

The key sees exactly what its person sees in Ordix and can only read. Data comes from Ordix live (Google data is cached
up to 30 minutes in Ordix).
