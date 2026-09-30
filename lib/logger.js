'use strict';

const pino = require('pino');
const { createRotatingDestination, logFileConfig } = require('./logFile');

const options = {
  level: process.env.LOG_LEVEL || 'info',
  base: { service: 'ccfleet' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie'],
    censor: '[redacted]',
  },
};

let fileConfig;
try {
  fileConfig = logFileConfig();
} catch (err) {
  process.stderr.write(`${JSON.stringify({ level: 60, time: new Date().toISOString(), service: 'ccfleet', event: 'config_error', code: err.code, msg: err.message })}\n`);
  process.exit(1);
}

const logger = fileConfig ? pino(options, createRotatingDestination(fileConfig)) : pino(options);

module.exports = logger;
