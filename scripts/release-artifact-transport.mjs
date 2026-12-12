import { createHash } from 'node:crypto';

// Retained readers verify archive bytes independently of candidate source policy.
export function checkArchive(artifact, archive) {
  if (archive.length !== artifact.size_in_bytes || createHash('sha256').update(archive).digest('hex') !== artifact.digest.slice(7))
    throw new Error('Artifact transport size or digest mismatch');
}
