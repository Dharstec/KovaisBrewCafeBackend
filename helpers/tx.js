const pool = require('../middleware/db');

/**
 * Run `fn(client)` inside one database transaction.
 * Commits when fn resolves, rolls back when it throws, and always
 * returns the connection to the pool exactly once.
 */
async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { withTransaction };
