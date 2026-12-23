'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Quarantine file: JSON list of test IDs excluded from the deterministic gate.
 * Quarantined tests are still run and reported, but their failures do not
 * fail the build (unless fail-on-flaky is set).
 */

function loadQuarantine(quarantinePath) {
  if (!quarantinePath || !fs.existsSync(quarantinePath)) {
    return { version: 1, quarantined: {}, detected: {} };
  }
  try {
    const data = JSON.parse(fs.readFileSync(quarantinePath, 'utf8'));
    if (!data.quarantined) data.quarantined = {};
    if (!data.detected) data.detected = {};
    return data;
  } catch {
    return { version: 1, quarantined: {}, detected: {} };
  }
}

function isQuarantined(quarantine, testId) {
  return Object.prototype.hasOwnProperty.call(quarantine.quarantined, testId);
}

function addToQuarantine(quarantine, testId, reason) {
  quarantine.quarantined[testId] = {
    reason,
    addedAt: new Date().toISOString(),
  };
}

function recordDetection(quarantine, testId, detail) {
  quarantine.detected[testId] = {
    ...detail,
    detectedAt: new Date().toISOString(),
  };
}

function saveQuarantine(quarantinePath, quarantine) {
  fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
  fs.writeFileSync(quarantinePath, JSON.stringify(quarantine, null, 2));
}

module.exports = {
  loadQuarantine,
  isQuarantined,
  addToQuarantine,
  recordDetection,
  saveQuarantine,
};
