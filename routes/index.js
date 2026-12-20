const express = require('express');
const router = express.Router();
const pool = require('../middleware/db');
const { pendingMigrations } = require('../scripts/migrate');

router.get('/', (req, res) => {
    res.send("Kovai's Brew Cafe is Running");
});

/* Liveness + readiness for monitoring: database reachable and schema current. */
router.get('/api/health', async (req, res) => {
    try {
        const pending = await pendingMigrations(pool);
        res.status(pending.length ? 503 : 200).json({
            status:   pending.length ? 'schema-outdated' : 'ok',
            database: 'up',
            pending_migrations: pending,
            uptime_s: Math.round(process.uptime())
        });
    } catch (err) {
        res.status(503).json({ status: 'error', database: 'down' });
    }
});

module.exports = router;
