const mysql = require('mysql2/promise');

// Shared connection settings, also used by scripts/init-db.js.
// DB_SSL=true is required for TiDB Cloud (and most hosted MySQL); leave it off for a local MySQL.
function connectionConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: process.env.DB_SSL === 'true' ? { minVersion: 'TLSv1.2', rejectUnauthorized: true } : undefined
  };
}

const pool = mysql.createPool({
  ...connectionConfig(),
  waitForConnections: true,
  connectionLimit: 5,
  queueLimit: 0
});

// Intake times like "08:00" are local wall-clock times, and queries compare them with NOW().
// Hosted databases (TiDB Cloud) run in UTC, so pin each connection to the app's timezone.
// Example: DB_TIMEZONE=Europe/Amsterdam. Leave unset for a local MySQL that already uses local time.
if (process.env.DB_TIMEZONE) {
  pool.pool.on('connection', (conn) => {
    conn.query('SET time_zone = ?', [process.env.DB_TIMEZONE], (err) => {
      if (err) console.error(`Could not set DB time_zone to ${process.env.DB_TIMEZONE}:`, err.message);
    });
  });
}

module.exports = pool;
module.exports.connectionConfig = connectionConfig;
