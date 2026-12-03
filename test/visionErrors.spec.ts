import { describe, expect, it } from 'vitest';
import { safeVisionError } from '../electron/llm/visionErrors';

describe('safeVisionError', () => {
  it('removes a configured key that does not match a known token pattern', () => {
    const key = 'opaque.provider.key:123456';
    const text = safeVisionError(`invalid credential ${key}; retry with ${key}`, key);
    expect(text).not.toContain(key);
    expect(text).toContain('invalid credential');
  });

  it('redacts other key formats returned by a provider', () => {
    const text = safeVisionError('Vision HTTP 401: sk-abcdefgh123456789', '');
    expect(text).not.toContain('abcdefgh123456789');
    expect(text).toContain('Vision HTTP 401');
  });
});
