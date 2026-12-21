'use strict';

// The /api/v1 routes for prompts between agents. See docs/spec.md.

const express = require('express');
const { z } = require('zod');
const { MESSAGE_ID_RE } = require('./agentMessages');
const { MAX_REPLY_CHARS, MAX_WAIT_SECONDS } = require('./agentMessaging');
const { MAX_PROMPT_LENGTH } = require('./schedules');

const DEFAULT_WAIT_SECONDS = 60;

const sendSchema = z.object({ prompt: z.string().min(1).max(MAX_PROMPT_LENGTH * 2) }).strict();

const wholeNumber = (max) => z.string().regex(/^\d{1,6}$/).transform(Number).pipe(z.number().int().min(1).max(max));
const messageId = z.string().regex(MESSAGE_ID_RE);
const waitSchema = z.object({
  root: z.string().optional(),
  message_id: messageId.optional(),
  timeout_seconds: wholeNumber(MAX_WAIT_SECONDS).optional(),
}).strict();
const replySchema = z.object({ max_chars: wholeNumber(MAX_REPLY_CHARS).optional() }).strict();

const AGENT_ERRORS = {
  INVALID_PROMPT: 400,
  AGENT_PROMPTS_OFF: 403,
  AGENT_PROMPTS_LOCKED: 403,
  PERMISSIONS_LOCKED: 403,
  HOP_LIMIT: 403,
  MESSAGE_NOT_FOUND: 404,
  NO_SESSION: 409,
  SESSION_BUSY: 409,
  SESSION_NEEDS_INPUT: 409,
  SESSION_NOT_READY: 409,
  INPUT_DRAFT: 409,
  INPUT_NOT_READY: 409,
  RATE_LIMITED: 429,
  WAIT_LIMIT: 429,
  DELIVERY_FAILED: 502,
};

// Returns true when it sent a response for a refusal.
function sendAgentError(res, err) {
  const status = AGENT_ERRORS[err.code];
  if (!status) return false;
  res.status(status).json({ error: err.message, code: err.code });
  return true;
}

// deps: { messaging, requireJson, projectFromParams, projectExistsOnDisk,
//   senderOf(req), sendKnownError(res, err) -> true when it responded }
function createAgentRoutes({ messaging, requireJson, projectFromParams, projectExistsOnDisk, senderOf, sendKnownError }) {
  const router = express.Router();

  const handle = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (sendAgentError(res, err) || sendKnownError(res, err)) return;
      next(err);
    }
  };
  const invalid = (res, error) => res.status(400).json({ error, code: 'INVALID_REQUEST' });

  async function existingProject(req, res) {
    const project = projectFromParams(req);
    if (await projectExistsOnDisk(project)) return project;
    res.status(404).json({ error: 'project not found', code: 'PROJECT_NOT_FOUND' });
    return null;
  }

  router.post('/projects/:project_name/messages', requireJson, handle(async (req, res) => {
    const parsed = sendSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, `body must be { "prompt": "..." } with at most ${MAX_PROMPT_LENGTH} characters`);
    const project = await existingProject(req, res);
    if (!project) return;
    res.status(201).json(await messaging.send(project, { prompt: parsed.data.prompt, sender: await senderOf(req), ip: req.ip }));
  }));

  router.get('/projects/:project_name/wait', handle(async (req, res) => {
    const parsed = waitSchema.safeParse(req.query);
    if (!parsed.success) return invalid(res, `message_id must be an id from a send, timeout_seconds a whole number from 1 to ${MAX_WAIT_SECONDS}`);
    const project = await existingProject(req, res);
    if (!project) return;
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const result = await messaging.wait(project, {
      messageId: parsed.data.message_id, timeoutSeconds: parsed.data.timeout_seconds ?? DEFAULT_WAIT_SECONDS, signal: gone.signal,
    });
    if (result) res.json(result);
  }));

  router.get('/messages/:message_id/reply', handle(async (req, res) => {
    const parsed = replySchema.safeParse(req.query);
    if (!parsed.success || !messageId.safeParse(req.params.message_id).success) {
      return invalid(res, `message_id must be an id from a send, max_chars a whole number from 1 to ${MAX_REPLY_CHARS}`);
    }
    res.json(await messaging.readReply(req.params.message_id, { maxChars: parsed.data.max_chars, sender: await senderOf(req), ip: req.ip }));
  }));

  return router;
}

module.exports = { createAgentRoutes, sendAgentError };
