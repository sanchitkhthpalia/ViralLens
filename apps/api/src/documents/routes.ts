import { createHash, randomUUID } from 'node:crypto';
import {
  deletion,
  documents,
  ingestion,
  versions,
  type Db,
  type Queue,
  type Storage,
} from '@docchat/db';
import {
  bestVersionMatch,
  CHAT_MESSAGES,
  DOCUMENT_MESSAGES,
  MIME_TYPES,
  TITLE_MAX_LENGTH,
  UPLOAD_MESSAGES,
  type DeletePreviewResponse,
  type DocumentListResponse,
  type DocumentResponse,
  type DocumentStatusResponse,
  type ErrorResponse,
  type Logger,
  type ServerConfig,
  type UploadErrorCode,
  type UsageResponse,
} from '@docchat/shared';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { RateLimiter } from '../auth/rate-limit';
import { getAuth, requireAuth } from '../auth/require-auth';
import type { SessionCookie } from '../auth/session-cookie';
import { attachmentHeader, cleanFilename, titleFromFilename, toDocumentDto } from './dto';
import { detectFileType } from './file-type';

export interface DocumentsDeps {
  db: Db;
  config: ServerConfig;
  logger: Logger;
  queue: Queue;
  storage: Storage;
  limiter: RateLimiter;
  cookie: SessionCookie;
}

const MB = 1024 * 1024;
// The upload holds a quota lock and writes up to MAX_FILE_SIZE_MB of bytes.
const UPLOAD_TX_TIMEOUT_MS = 30_000;
// Cascades through chunks with embeddings; a long PDF has hundreds.
const DELETE_TX_TIMEOUT_MS = 30_000;

const mergeRequestSchema = z.object({ into: z.uuid() }).strict();

const uploadFieldsSchema = z.object({
  title: z.string().trim().min(1).max(TITLE_MAX_LENGTH).optional(),
});

type UploadError = { status: number; code: UploadErrorCode; message: string };

function sendError(res: Response, error: UploadError): void {
  const body: ErrorResponse = { error: error.message, code: error.code };
  res.status(error.status).json(body);
}

function notFound(res: Response, message: string = DOCUMENT_MESSAGES.notFound): void {
  const body: ErrorResponse = { error: message };
  res.status(404).json(body);
}

export function documentsRouter(deps: DocumentsDeps): express.Router {
  const { db, config, logger, queue, storage, limiter } = deps;
  const router = express.Router();
  router.use(requireAuth(db, deps.cookie));

  const maxFileBytes = config.MAX_FILE_SIZE_MB * MB;
  const uploadRule = { scope: 'upload-user', max: config.UPLOADS_PER_HOUR, windowSeconds: 3600 };

  // Memory storage: the file is at most MAX_FILE_SIZE_MB, and it goes to
  // Postgres as one parameter anyway. Nothing touches the local disk.
  const parseUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFileBytes, files: 1, fields: 2, parts: 3, fieldSize: 2048 },
    // Browsers send UTF-8 filenames without declaring a charset.
    defParamCharset: 'utf8',
  }).single('file');

  function runParser(req: Request, res: Response): Promise<UploadError | null> {
    return new Promise((resolve) => {
      parseUpload(req, res, (error: unknown) => {
        if (!error) {
          resolve(null);
        } else if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
          resolve({
            status: 413,
            code: 'file_too_large',
            message: UPLOAD_MESSAGES.fileTooLarge(config.MAX_FILE_SIZE_MB),
          });
        } else {
          // Other multer limits and malformed multipart bodies.
          resolve({ status: 400, code: 'invalid_upload', message: UPLOAD_MESSAGES.invalidUpload });
        }
      });
    });
  }

  /**
   * One upload. With targetDocumentId null it creates a document; otherwise
   * it adds a new version to that document, which becomes current once it
   * has been ingested.
   */
  async function upload(req: Request, res: Response, targetDocumentId: string | null) {
    const { userId } = getAuth(req);
    const started = Date.now();

    // Before reading the body: a missing document shouldn't cost an upload.
    if (
      targetDocumentId !== null &&
      !(await db.withUser(userId, (tx) => documents.getDocument(tx, targetDocumentId)))
    ) {
      notFound(res);
      return;
    }

    // Before reading the body, so a rate-limited client can't make us buffer it.
    const limit = await limiter.check(uploadRule, userId);
    if (!limit.allowed) {
      res.set('Retry-After', String(limit.retryAfterSeconds));
      sendError(res, {
        status: 429,
        code: 'rate_limited',
        message: UPLOAD_MESSAGES.rateLimited(limit.retryAfterSeconds),
      });
      return;
    }

    const parseError = await runParser(req, res);
    if (parseError) {
      sendError(res, parseError);
      return;
    }
    const file = req.file;
    if (!file) {
      sendError(res, { status: 400, code: 'no_file', message: UPLOAD_MESSAGES.noFile });
      return;
    }
    const fields = uploadFieldsSchema.safeParse(req.body ?? {});
    if (!fields.success) {
      sendError(res, { status: 400, code: 'invalid_title', message: UPLOAD_MESSAGES.invalidTitle });
      return;
    }

    const detected = detectFileType(file.buffer);
    if (!detected.ok) {
      const errors: Record<typeof detected.reason, UploadError> = {
        empty: { status: 422, code: 'empty_file', message: UPLOAD_MESSAGES.emptyFile },
        unsupported: {
          status: 415,
          code: 'unsupported_type',
          message: UPLOAD_MESSAGES.unsupportedType,
        },
        text_not_utf8: { status: 422, code: 'text_not_utf8', message: UPLOAD_MESSAGES.textNotUtf8 },
      };
      sendError(res, errors[detected.reason]);
      return;
    }

    const filename = cleanFilename(file.originalname);
    const sizeBytes = file.buffer.length;
    const sha256 = createHash('sha256').update(file.buffer).digest();

    const outcome = await db.withUser(
      userId,
      async (
        tx,
      ): Promise<
        UploadError | { documentId: string; versionId: string; document: documents.DocumentRecord }
      > => {
        await documents.lockUploads(tx);
        const usage = await documents.getUsage(tx);
        if (targetDocumentId === null && usage.documentCount >= config.USER_MAX_DOCUMENTS) {
          return {
            status: 403,
            code: 'document_quota',
            message: UPLOAD_MESSAGES.documentQuota(config.USER_MAX_DOCUMENTS),
          };
        }
        const userLimit = config.USER_STORAGE_LIMIT_MB * MB;
        if (usage.usedBytes + sizeBytes > userLimit) {
          return {
            status: 403,
            code: 'storage_quota',
            message: UPLOAD_MESSAGES.storageQuota(usage.usedBytes, userLimit),
          };
        }
        const databaseBytes = await documents.databaseSizeBytes(tx);
        if (databaseBytes + sizeBytes > config.GLOBAL_STORAGE_CAP_MB * MB) {
          logger.warn('global storage cap reached', { databaseBytes });
          return {
            status: 503,
            code: 'global_storage_full',
            message: UPLOAD_MESSAGES.globalStorageFull,
          };
        }

        const fileInfo = { filename, mimeType: MIME_TYPES[detected.kind], sizeBytes, sha256 };
        let ids: { documentId: string; versionId: string };
        if (targetDocumentId === null) {
          const title = fields.data.title ?? titleFromFilename(filename, TITLE_MAX_LENGTH);
          ids = await documents.createDocument(tx, { ...fileInfo, title });
          // By name for now. Ingestion checks again with the content.
          const candidates = await versions.versionCandidates(tx, ids.documentId);
          await versions.setSuggestion(
            tx,
            ids.documentId,
            bestVersionMatch({ title, filename }, candidates),
          );
        } else {
          const created = await versions.createVersion(tx, targetDocumentId, fileInfo);
          if (!created) {
            return {
              status: 404,
              code: 'document_not_found',
              message: DOCUMENT_MESSAGES.notFound,
            };
          }
          ids = { documentId: targetDocumentId, versionId: created.versionId };
        }
        await storage.put(tx, ids.versionId, file.buffer);
        const ingestionJobId = randomUUID();
        await ingestion.createJob(tx, { id: ingestionJobId, versionId: ids.versionId });
        await queue.sendIngest(tx, { userId, ...ids, ingestionJobId });
        // Read before commit, so the response shows the upload as it was
        // stored, whatever the worker does next.
        const document = await documents.getDocument(tx, ids.documentId);
        if (!document) {
          throw new Error('upload: document missing before commit');
        }
        return { ...ids, document };
      },
      { timeoutMs: UPLOAD_TX_TIMEOUT_MS },
    );

    if ('status' in outcome) {
      sendError(res, outcome);
      return;
    }
    logger.info('document uploaded', {
      documentId: outcome.documentId,
      versionId: outcome.versionId,
      newVersion: targetDocumentId !== null,
      kind: detected.kind,
      sizeBytes,
      ms: Date.now() - started,
    });
    const body: DocumentResponse = { document: toDocumentDto(outcome.document) };
    res.status(201).json(body);
  }

  router.post('/', (req, res) => upload(req, res, null));
  router.post('/:id/versions', (req, res) => upload(req, res, req.params.id));

  // "New version of X": the user accepts the suggestion, or picks X.
  router.post('/:id/merge', async (req, res) => {
    const parsed = mergeRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      notFound(res, DOCUMENT_MESSAGES.mergeTargetNotFound);
      return;
    }
    const { userId } = getAuth(req);
    const outcome = await db.withUser(userId, async (tx) => {
      const merged = await versions.mergeInto(tx, req.params.id, parsed.data.into, {
        keepFiles: config.VERSION_HISTORY_ENABLED,
      });
      return merged.ok
        ? { merged, document: await documents.getDocument(tx, parsed.data.into) }
        : { merged, document: null };
    });
    if (!outcome.merged.ok || !outcome.document) {
      const reason = outcome.merged.ok ? 'not_found' : outcome.merged.reason;
      if (reason === 'not_found') {
        notFound(res);
      } else {
        const body: ErrorResponse = {
          error:
            reason === 'same_document'
              ? DOCUMENT_MESSAGES.mergeSameDocument
              : DOCUMENT_MESSAGES.mergeHasVersions,
        };
        res.status(409).json(body);
      }
      return;
    }
    logger.info('document merged', {
      sourceId: req.params.id,
      documentId: outcome.document.id,
      versionId: outcome.merged.versionId,
      madeCurrent: outcome.merged.madeCurrent,
    });
    const body: DocumentResponse = { document: toDocumentDto(outcome.document) };
    res.json(body);
  });

  router.get('/:id/delete-preview', async (req, res) => {
    const preview = await db.withUser(getAuth(req).userId, (tx) =>
      deletion.deletePreview(tx, req.params.id),
    );
    if (!preview) {
      notFound(res);
      return;
    }
    const body: DeletePreviewResponse = preview;
    res.json(body);
  });

  // Delete means gone: every version, file, chunk, embedding and job, and
  // the text of every answer that cited the document, in one transaction.
  router.delete('/:id', async (req, res) => {
    const started = Date.now();
    const result = await db.withUser(
      getAuth(req).userId,
      (tx) => deletion.deleteDocument(tx, req.params.id, CHAT_MESSAGES.removed),
      { timeoutMs: DELETE_TX_TIMEOUT_MS },
    );
    if (!result) {
      notFound(res);
      return;
    }
    logger.info('document deleted', {
      documentId: req.params.id,
      ...result,
      ms: Date.now() - started,
    });
    res.status(204).end();
  });

  // "Separate document": dismiss the suggestion for good.
  router.post('/:id/keep-separate', async (req, res) => {
    const doc = await db.withUser(getAuth(req).userId, async (tx) =>
      (await versions.dismissSuggestion(tx, req.params.id))
        ? documents.getDocument(tx, req.params.id)
        : null,
    );
    if (!doc) {
      notFound(res);
      return;
    }
    const body: DocumentResponse = { document: toDocumentDto(doc) };
    res.json(body);
  });

  router.get('/', async (req, res) => {
    const list = await db.withUser(getAuth(req).userId, (tx) => documents.listDocuments(tx));
    const body: DocumentListResponse = { documents: list.map(toDocumentDto) };
    res.json(body);
  });

  router.get('/:id', async (req, res) => {
    const doc = await db.withUser(getAuth(req).userId, (tx) =>
      documents.getDocument(tx, req.params.id),
    );
    if (!doc) {
      notFound(res);
      return;
    }
    const body: DocumentResponse = { document: toDocumentDto(doc) };
    res.json(body);
  });

  router.get('/:id/status', async (req, res) => {
    const status = await db.withUser(getAuth(req).userId, (tx) =>
      documents.getIngestionStatus(tx, req.params.id),
    );
    if (!status) {
      notFound(res);
      return;
    }
    const body: DocumentStatusResponse = { documentId: req.params.id, ...status };
    res.json(body);
  });

  // The original file, for the PDF viewer and downloads. Read in one
  // transaction, sent after it commits.
  router.get('/:id/versions/:vid/file', async (req, res) => {
    const found = await db.withUser(getAuth(req).userId, async (tx) => {
      const version = await documents.getVersion(tx, req.params.id, req.params.vid);
      if (!version) {
        return null;
      }
      const bytes = await storage.get(tx, version.id);
      return bytes ? { version, bytes } : null;
    });
    if (!found) {
      notFound(res, DOCUMENT_MESSAGES.versionNotFound);
      return;
    }
    const { version, bytes } = found;
    res.set({
      'Content-Type':
        version.mimeType === MIME_TYPES.txt ? 'text/plain; charset=utf-8' : version.mimeType,
      'Content-Length': String(bytes.length),
      'Content-Disposition': attachmentHeader(version.filename),
      // No caches anywhere: the browser, the Next proxy or a CDN.
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      // If the browser renders it anyway, it runs nothing.
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.end(bytes);
  });

  return router;
}

export function usageRouter(deps: Pick<DocumentsDeps, 'db' | 'config' | 'cookie'>): express.Router {
  const { db, config } = deps;
  const router = express.Router();
  router.use(requireAuth(db, deps.cookie));
  router.get('/', async (req, res) => {
    const usage = await db.withUser(getAuth(req).userId, (tx) => documents.getUsage(tx));
    const body: UsageResponse = {
      storage: { usedBytes: usage.usedBytes, limitBytes: config.USER_STORAGE_LIMIT_MB * MB },
      documents: { count: usage.documentCount, limit: config.USER_MAX_DOCUMENTS },
      maxFileBytes: config.MAX_FILE_SIZE_MB * MB,
    };
    res.json(body);
  });
  return router;
}
