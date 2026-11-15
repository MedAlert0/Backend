const { HttpError } = require('../middleware/errorHandler');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function isValidTime(value) {
  return typeof value === 'string' && TIME_RE.test(value);
}

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(400, `Field '${field}' is required and must be a non-empty string.`);
  }
  return value.trim();
}

function requireInt(body, field, { min = 0, optional = false } = {}) {
  const value = body[field];
  if (value === undefined || value === null) {
    if (optional) return null;
    throw new HttpError(400, `Field '${field}' is required.`);
  }
  if (!Number.isInteger(value) || value < min) {
    throw new HttpError(400, `Field '${field}' must be an integer >= ${min}.`);
  }
  return value;
}

function parseIdParam(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) {
    throw new HttpError(400, "Query parameter 'id' is required and must be a positive integer.");
  }
  return id;
}

module.exports = { isValidDate, isValidTime, requireString, requireInt, parseIdParam };
