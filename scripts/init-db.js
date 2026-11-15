// Creates all MedAlert tables and lookup rows in the database configured in .env.
// Usage: npm run db:init
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const mysql = require('mysql2/promise');
const { connectionConfig } = require('../src/config/db');

async function main() {
  const config = connectionConfig();
  if (!config.database) throw new Error('DB_NAME is not set in .env');

  console.log(`Connecting to ${config.host}:${config.port} (TLS ${config.ssl ? 'on' : 'off'})...`);

  // Connect without a database first so it can be created if it does not exist yet.
  const conn = await mysql.createConnection({ ...config, database: undefined, multipleStatements: true });
  try {
    await conn.query(`CREATE DATABASE IF NOT EXISTS \`${config.database}\``);
    await conn.query(`USE \`${config.database}\``);

    const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8');
    await conn.query(schema);

    const [tables] = await conn.query('SHOW TABLES');
    console.log(`Database '${config.database}' is ready with tables:`);
    for (const row of tables) console.log(`  - ${Object.values(row)[0]}`);
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('Database setup failed:', err.message);
  process.exit(1);
});
