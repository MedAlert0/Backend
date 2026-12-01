// Compartment numbers of the pill box: 1-6 = A-F (same numbering as pills/intake).
const MIN_COMPARTMENT = 1;
const MAX_COMPARTMENT = 6;

// Validates a { compartments: [...] } request body.
// Returns { compartments } when valid, otherwise { error } with a message for the client.
function validateCompartments(body) {
  if (body == null || typeof body !== 'object' || !('compartments' in body)) {
    return { error: 'compartments is required.' };
  }

  const { compartments } = body;
  if (!Array.isArray(compartments)) {
    return { error: 'compartments must be an array.' };
  }
  if (compartments.length === 0) {
    return { error: 'compartments must not be empty.' };
  }

  const invalid = compartments.find(
    (c) => !Number.isInteger(c) || c < MIN_COMPARTMENT || c > MAX_COMPARTMENT
  );
  if (invalid !== undefined) {
    return {
      error: `Invalid compartment ${JSON.stringify(invalid)}: must be an integer from ${MIN_COMPARTMENT} to ${MAX_COMPARTMENT}.`,
    };
  }

  const duplicate = compartments.find((c, i) => compartments.indexOf(c) !== i);
  if (duplicate !== undefined) {
    return { error: `Duplicate compartment ${duplicate}.` };
  }

  return { compartments };
}

module.exports = { validateCompartments, MIN_COMPARTMENT, MAX_COMPARTMENT };
