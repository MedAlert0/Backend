// One-time migration: hashes passwords that are still stored as plain text.
//
// Before bcrypt, the server stored the typed password itself in user.password_hash.
// Login now compares with bcrypt, which never matches plain text, so those users
// could not log in until this has run. Run it once, right when the new code goes live:
//
//   node scripts/hash-existing-passwords.js           # dry run: only counts, changes nothing
//   node scripts/hash-existing-passwords.js --apply   # hashes them
//
// Safe to run more than once: values that are already bcrypt hashes are skipped.
// Uses the same DB_* settings from .env as the server.
require('dotenv').config();
const bcrypt = require('bcrypt');
const db = require('../src/config/db');

const SALT_ROUNDS = 10; // same as src/controllers/auth.js
const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const apply = process.argv.includes('--apply');

async function main() {
  // A bcrypt hash is 60 characters: a shorter column would cut it off and break logins.
  const [columns] = await db.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS size FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user' AND COLUMN_NAME = 'password_hash'`
  );
  if (columns.length === 0) throw new Error('Column user.password_hash not found.');
  if (columns[0].size != null && columns[0].size < 60) {
    throw new Error(
      `user.password_hash holds only ${columns[0].size} characters; bcrypt needs 60. ` +
      'Run first: ALTER TABLE user MODIFY password_hash VARCHAR(60) NOT NULL;'
    );
  }

  const [users] = await db.query('SELECT id, password_hash FROM user');
  const plain = users.filter((u) => u.password_hash && !BCRYPT_HASH.test(u.password_hash));
  console.log(`${users.length} users, ${plain.length} with a plain-text password.`);

  if (!apply) {
    console.log('Dry run: nothing changed. Add --apply to hash them.');
    return;
  }

  for (const user of plain) {
    const hash = await bcrypt.hash(user.password_hash, SALT_ROUNDS);
    // Only update if the value is still the same plain text (nobody changed it meanwhile).
    await db.execute(
      'UPDATE user SET password_hash = ? WHERE id = ? AND password_hash = ?',
      [hash, user.id, user.password_hash]
    );
  }
  console.log(`Hashed ${plain.length} passwords.`);
}

main()
  .catch((err) => {
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => db.end());
