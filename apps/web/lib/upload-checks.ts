import { UPLOAD_MESSAGES, type UsageResponse } from '@docchat/shared';

export const ACCEPT =
  '.pdf,.docx,.txt,application/pdf,text/plain,' +
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const EXTENSIONS = ['.pdf', '.docx', '.txt'];
const MB = 1024 * 1024;

/**
 * Checks a file in the browser before uploading it, so a file that is too
 * large isn't sent at all. The limits come from the server, and the server
 * checks again: this only saves the user a wasted upload. Returns the
 * message to show, or null when the file can be sent.
 */
export function checkFile(file: File, usage: UsageResponse | null): string | null {
  const name = file.name.toLowerCase();
  if (!EXTENSIONS.some((ext) => name.endsWith(ext))) return UPLOAD_MESSAGES.unsupportedType;
  if (file.size === 0) return UPLOAD_MESSAGES.emptyFile;
  if (!usage) return null;
  if (file.size > usage.maxFileBytes) {
    return UPLOAD_MESSAGES.fileTooLarge(Math.round(usage.maxFileBytes / MB));
  }
  // A new version counts in full too: the old file is only removed once the
  // new one is ready, and the server checks the same way.
  if (usage.storage.usedBytes + file.size > usage.storage.limitBytes) {
    return UPLOAD_MESSAGES.storageQuota(usage.storage.usedBytes, usage.storage.limitBytes);
  }
  return null;
}
