const jwt = require('jsonwebtoken');

// Checks the "Authorization: Bearer <token>" header and puts the logged-in
// user's id on req.userId. Answers 401 when the token is missing or invalid.
function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';

  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Not logged in.' });
  }

  const token = header.slice('Bearer '.length);

  try {
    // Pin the algorithm so a token signed any other way is rejected.
    const payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (!Number.isInteger(payload.userId) || payload.userId <= 0) {
      return res.status(401).json({ error: 'Invalid or expired token.' });
    }
    req.userId = payload.userId;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token.' });
  }
}

module.exports = requireAuth;
