import React, { useEffect, useState } from 'react';
import { resolveAssetUrl } from '../services/api';

interface CoverImageProps {
  /** Cover URL as returned by the API (private covers arrive as short-lived signed URLs). */
  coverUrl?: string | null;
  alt: string;
  className?: string;
  loading?: 'lazy' | 'eager';
  /** Shown when there is no cover or the image cannot be loaded. */
  fallback: React.ReactNode;
}

/**
 * Book cover with a real fallback. A missing cover, a deleted file or an expired
 * signed URL (private covers are signed for a limited time) shows `fallback`
 * instead of a broken image. It never retries with an unsigned URL: a private
 * cover must stay private.
 */
export const CoverImage: React.FC<CoverImageProps> = ({ coverUrl, alt, className, loading, fallback }) => {
  const src = resolveAssetUrl(coverUrl);
  const [failed, setFailed] = useState(false);

  // A new URL (another book, or a freshly signed link after a refresh) gets a new attempt.
  useEffect(() => setFailed(false), [src]);

  if (!src || failed) return <>{fallback}</>;
  return <img src={src} alt={alt} className={className} loading={loading} onError={() => setFailed(true)} />;
};
