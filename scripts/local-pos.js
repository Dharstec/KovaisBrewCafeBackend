// Local review with an explicitly local database and a separately built UI.
const express = require('express');
const path = require('node:path');
const fs = require('node:fs');
require('dotenv').config();

if (!['localhost', '127.0.0.1', '::1'].includes(process.env.POSTGRESQL_HOST)) {
  throw new Error('Local preview requires a local PostgreSQL database.');
}
const root = path.resolve(__dirname, '../../KovaisBrewFrontend/dist/pos-local/browser');
if (!fs.existsSync(path.join(root, 'index.html'))) {
  throw new Error('Build the frontend first with npm run build -- --configuration local');
}
const port = Number(process.env.LOCAL_POS_PORT || 4270);
const origin = 'http://127.0.0.1:' + port;
process.env.CORS_ORIGINS = origin;
process.env.APP_URL = ''; // No outgoing email from this preview.
const { createApp } = require('../app');
const router = express();
router.use((req, res, next) => {
  if (req.get('host') !== '127.0.0.1:' + port || (req.get('origin') && req.get('origin') !== origin)) {
    return res.sendStatus(403);
  }
  next();
});
router.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(express.static(root, { index: false }));
router.get(/^(?!\/api(?:\/|$)).*/, (req, res) => res.sendFile(path.join(root, 'index.html')));
router.use(createApp());
router.listen(port, '127.0.0.1', () => console.log('Local café login at ' + origin + '/login'));
