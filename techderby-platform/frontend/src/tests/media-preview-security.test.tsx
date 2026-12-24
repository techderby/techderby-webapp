import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { sanitizeMediaUrl } from '../lib/html-sanitizer';

describe('editor image preview boundary', () => {
  it.each(['https://example.test/" onerror="alert(1)', '/uploads/"><script>alert(1)</script>',
    'https://example.test/?q=&quot; onerror=alert(1)'])('keeps URL text inside the image attribute: %s', (value) => {
    // Both article and event editors use this same sanitizer and JSX attribute.
    const { container } = render(<img src={sanitizeMediaUrl(value)} alt="Preview" />);
    expect(container.querySelectorAll('img')).toHaveLength(1);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')?.hasAttribute('onerror')).toBe(false);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(value);
  });

  it.each(['data:image/svg+xml,<svg onload=alert(1)>', 'javascript:alert(1)', 'vbscript:alert(1)'])(
    'does not render an executable image URL: %s', (value) => {
      const src = sanitizeMediaUrl(value);
      const { container } = render(src ? <img src={src} alt="Preview" /> : null);
      expect(container.querySelector('img')).toBeNull();
    },
  );

  it.each(['https://example.test/image.png', '/uploads/image.webp', 'blob:https://example.test/preview'])(
    'preserves supported previews: %s', (value) => expect(sanitizeMediaUrl(value)).toBe(value),
  );
});
