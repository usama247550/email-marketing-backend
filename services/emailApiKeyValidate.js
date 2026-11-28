'use strict';

const { normalizeApiKey, validateBrevoApiKey } = require('./brevoClient');
const { validateResendApiKey } = require('./resendClient');

async function validateEmailApiKey(provider, apiKey) {
  const clean = normalizeApiKey(apiKey);
  if (provider === 'resend') {
    return validateResendApiKey(clean);
  }
  return validateBrevoApiKey(clean);
}

module.exports = {
  normalizeApiKey,
  validateEmailApiKey,
};