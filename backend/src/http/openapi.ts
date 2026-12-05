import { config } from '../config.js';
import { CATEGORIES, STATUSES, WEBHOOK_EVENTS } from '../domain/types.js';

const error = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} },
      required: ['code', 'message'],
    },
  },
};

const errorResponse = (description: string) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } });

export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Heron Contracts public API',
    version: '1.0.0',
    description: [
      'API for partner systems (procurement, e-signing) to read contracts, upload new ones and record signings.',
      '',
      '**Authentication.** An Admin creates API keys under *Settings → API keys*. Send the key as `Authorization: Bearer <key>`. ',
      'Read-only keys can list and fetch contracts; read-write keys can also create contracts and record signings.',
      '',
      `**Rate limits.** Each key may make ${config.API_RATE_LIMIT_PER_MINUTE} requests per minute by default (an Admin can choose a different limit per key). `,
      'Every response carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds until the window resets). ',
      'Past the limit the API answers `429 Too Many Requests` with a `Retry-After` header.',
      '',
      '**Pagination.** Lists are ordered by last change (`updated_at`, then `id`) and use opaque cursors: pass `next_cursor` back as `cursor` until it is `null`. ',
      'Combined with `changed_since` this lets a partner keep a local copy in sync.',
      '',
      `**Webhooks.** Admins can register URLs for ${WEBHOOK_EVENTS.map((e) => `\`${e}\``).join(', ')}. `,
      'Each delivery is a JSON POST signed with HMAC-SHA256: header `X-Heron-Signature: t=<unix seconds>,v1=<hex hmac of "t.body">` using the webhook secret. ',
      'Failed deliveries are retried with exponential backoff (6 attempts).',
    ].join('\n'),
  },
  servers: [{ url: '/api/v1' }],
  security: [{ apiKey: [] }],
  components: {
    securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'API key created by an Admin' } },
    schemas: {
      Error: error,
      Contract: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          external_reference: { type: ['string', 'null'] },
          title: { type: ['string', 'null'] },
          status: { type: 'string', enum: STATUSES },
          category: { type: ['string', 'null'], enum: [...CATEGORIES, null] },
          value: { type: ['number', 'null'], description: 'In the organisation\'s currency' },
          start_date: { type: ['string', 'null'], format: 'date' },
          end_date: { type: ['string', 'null'], format: 'date' },
          term_months: { type: ['integer', 'null'] },
          notice_period_months: { type: 'integer', description: 'The contract\'s own notice period or the organisation default' },
          notice_deadline: { type: ['string', 'null'], format: 'date' },
          auto_renew: { type: ['boolean', 'null'] },
          renewal_term_months: { type: ['integer', 'null'] },
          signed_date: { type: ['string', 'null'], format: 'date' },
          processing_status: { type: 'string', enum: ['pending', 'processing', 'done', 'failed'] },
          counterparty: { type: ['object', 'null'], properties: { id: { type: 'integer' }, name: { type: 'string' } } },
          owner: { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' }, email: { type: 'string' } } },
          version: { type: 'integer' },
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
    headers: {
      'X-RateLimit-Limit': { schema: { type: 'integer' } },
      'X-RateLimit-Remaining': { schema: { type: 'integer' } },
      'X-RateLimit-Reset': { schema: { type: 'integer' } },
    },
  },
  paths: {
    '/contracts': {
      get: {
        summary: 'List contracts',
        parameters: [
          { name: 'state', in: 'query', schema: { type: 'string' }, description: `Comma-separated states: ${STATUSES.join(', ')}` },
          { name: 'changed_since', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Only contracts changed at or after this instant (ISO 8601 with offset)' },
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 200, default: 50 } },
          { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'next_cursor from the previous page' },
        ],
        responses: {
          200: {
            description: 'A page of contracts',
            headers: { 'X-RateLimit-Limit': { $ref: '#/components/headers/X-RateLimit-Limit' }, 'X-RateLimit-Remaining': { $ref: '#/components/headers/X-RateLimit-Remaining' } },
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: { data: { type: 'array', items: { $ref: '#/components/schemas/Contract' } }, next_cursor: { type: ['string', 'null'] } },
                },
              },
            },
          },
          400: errorResponse('Invalid parameters'),
          401: errorResponse('Missing or invalid API key'),
          429: errorResponse('Rate limit exceeded'),
        },
      },
      post: {
        summary: 'Create a contract by uploading a PDF (read-write keys)',
        description: 'Creates a Draft contract. Its key terms are read from the PDF in the background; poll the contract or watch processing_status.',
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary', description: 'Text-based PDF, at most 10 MB' },
                  external_reference: { type: 'string', maxLength: 255 },
                  owner_email: { type: 'string', format: 'email', description: 'Owner of the new contract (defaults to the Admin who created the key)' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Created', content: { 'application/json': { schema: { type: 'object', properties: { data: { $ref: '#/components/schemas/Contract' } } } } } },
          400: errorResponse('Not a PDF, too large, or invalid owner'),
          401: errorResponse('Missing or invalid API key'),
          403: errorResponse('Read-only key'),
          429: errorResponse('Rate limit exceeded'),
        },
      },
    },
    '/contracts/{id}': {
      get: {
        summary: 'Get one contract',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: {
          200: { description: 'The contract', content: { 'application/json': { schema: { type: 'object', properties: { data: { $ref: '#/components/schemas/Contract' } } } } } },
          404: errorResponse('Not found'),
        },
      },
    },
    '/contracts/{id}/signing': {
      post: {
        summary: 'Record that a Ready to sign contract was signed (read-write keys)',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'object', required: ['signed_date'], properties: { signed_date: { type: 'string', format: 'date' } } } } },
        },
        responses: {
          200: { description: 'The contract, now Active', content: { 'application/json': { schema: { type: 'object', properties: { data: { $ref: '#/components/schemas/Contract' } } } } } },
          400: errorResponse('Invalid or future date'),
          403: errorResponse('Read-only key'),
          404: errorResponse('Not found'),
          422: errorResponse('The contract is not Ready to sign'),
        },
      },
    },
  },
  webhooks: Object.fromEntries(
    WEBHOOK_EVENTS.map((e) => [
      e,
      {
        post: {
          summary: `${e} event`,
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', format: 'uuid' },
                    type: { const: e },
                    created_at: { type: 'string', format: 'date-time' },
                    organisation_id: { type: 'integer' },
                    data: { type: 'object', properties: { contract: { $ref: '#/components/schemas/Contract' } } },
                  },
                },
              },
            },
          },
          responses: { 200: { description: 'Any 2xx acknowledges the delivery' } },
        },
      },
    ]),
  ),
};
