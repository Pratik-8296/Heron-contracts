import pino from 'pino';
import { config } from '../config.js';

export const logger = pino({
  level: config.LOG_LEVEL,
  base: { instance: config.INSTANCE_ID },
  redact: ['req.headers.authorization', 'req.headers.cookie', 'password', '*.password', 'signatoryId'],
});
