const { createApp } = require("./app");
const pool = require("./middleware/db");
const { pendingMigrations } = require("./scripts/migrate");

const app  = createApp();
const port = process.env.PORT || 3000;

const server = app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
    warnIfSchemaOutdated();
});

/* The API needs every migration in migrations/; say so loudly if not. */
async function warnIfSchemaOutdated() {
    try {
        const pending = await pendingMigrations(pool);
        if (pending.length) {
            console.error(
                `\n⚠️  Database schema is out of date. Pending migrations:\n   ${pending.join('\n   ')}\n` +
                `   Run: npm run migrate   (see DEPLOY.md for the safe order)\n`
            );
        }
    } catch (err) {
        console.error('Could not check database migrations:', err.message);
    }
}

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection:', reason);
});

/* Finish in-flight requests before exiting (pm2 / systemd restarts). */
function shutdown(signal) {
    console.log(`${signal} received, shutting down…`);
    server.close(() => {
        pool.end().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));
