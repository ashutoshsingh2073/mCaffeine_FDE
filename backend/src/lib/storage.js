import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { logger } from './logger.js';

// PDFs live in a PRIVATE Supabase Storage bucket, never on the server's disk
// (Render's disk is wiped on every restart/deploy). Users never get a
// permanent link: the API hands out short-lived signed URLs after checking
// that the user may see that PO.
export const SIGNED_URL_SECONDS = 60;

export function createStorage({
  url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_SERVICE_ROLE_KEY,
  bucket = process.env.SUPABASE_BUCKET || 'po-pdfs',
} = {}) {
  let client;
  const files = () => {
    if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set');
    client ??= createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    return client.storage.from(bucket);
  };

  return {
    // Random object name: reveals nothing (no PO number, no user) and can't collide.
    async upload(buffer) {
      const path = `pos/${randomUUID()}.pdf`;
      const { error } = await files().upload(path, buffer, { contentType: 'application/pdf', upsert: false });
      if (error) throw new Error(`Storage upload failed: ${error.message}`);
      return path;
    },

    async remove(path) {
      const { error } = await files().remove([path]);
      if (error) throw new Error(`Storage delete failed: ${error.message}`);
    },

    async signedUrl(path, seconds = SIGNED_URL_SECONDS) {
      const { data, error } = await files().createSignedUrl(path, seconds);
      if (error) throw new Error(`Could not sign URL: ${error.message}`);
      return data.signedUrl;
    },
  };
}

// Best-effort delete used for clean-up; logs instead of throwing so the
// original error (the one the user should hear about) is not hidden.
export async function removeQuietly(storage, path, reason) {
  try {
    await storage.remove(path);
    logger.info('Removed PDF from storage', { path, reason });
  } catch (err) {
    logger.error('Could not remove PDF from storage (orphaned file)', { path, reason, error: err.message });
  }
}
