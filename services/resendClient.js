'use strict';

const axios = require('axios');

const { normalizeApiKey } = require('./brevoClient');

function classifyResendKey(apiKey) {
  const trimmed = normalizeApiKey(apiKey);
  if (trimmed.startsWith('re_')) return 'api';
  return 'unknown';
}

/**
 * @returns {Promise<{ ok: boolean, message?: string, domainCount?: number, status?: number }>}
 */
async function validateResendApiKey(apiKey) {
  const trimmed = normalizeApiKey(apiKey);
  if (!trimmed) {
    return { ok: false, message: 'API key is empty' };
  }

  if (!trimmed.startsWith('re_')) {
    return {
      ok: false,
      message:
        'Invalid Resend key. Use an API key starting with re_ (from Resend → API Keys — not SMTP password alone).',
    };
  }

  try {
    const response = await axios.get('https://api.resend.com/domains', {
      headers: { Authorization: `Bearer ${trimmed}` },
      timeout: 15000,
    });
    const domains = response.data?.data || [];
    return { ok: true, domainCount: domains.length };
  } catch (error) {
    const status = error.response?.status;
    const msg =
      error.response?.data?.message ||
      error.response?.data?.error ||
      error.message ||
      'Resend rejected this API key';

  // Some keys only have "send" permission — domains list fails but send still works.
    if (status === 403 && trimmed.startsWith('re_')) {
      return { ok: true, domainCount: null, limitedVerify: true };
    }
    if (status === 401) {
      return { ok: false, message: msg || 'Invalid Resend API key', status };
    }
    return { ok: false, message: msg, status };
  }
}

module.exports = {
  classifyResendKey,
  validateResendApiKey,
};